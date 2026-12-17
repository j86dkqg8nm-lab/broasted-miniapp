function appIdentity(){return String(window.Telegram?.WebApp?.initDataUnsafe?.user?.id||"guest");}
const BROASTED_ANIMATIONS_KEY="broasted_animations_enabled_v1";
function animationsEnabled(){try{return localStorage.getItem(BROASTED_ANIMATIONS_KEY)!=="false";}catch{return true;}}
function applyAnimationPreference(enabled){document.documentElement.classList.toggle("animations-off",!enabled);}
applyAnimationPreference(animationsEnabled());
function identitySuffix(){return "_"+appIdentity();}
const PROFILE_KEY="broasted_customer_profile_v1"+identitySuffix();
function loadCustomerProfile(){try{const p=JSON.parse(localStorage.getItem(PROFILE_KEY)||"null");return p&&typeof p.name==="string"&&typeof p.phone==="string"&&p.phoneVerified===true?p:null;}catch{return null;}}
function applyCustomerProfile(profile){document.getElementById("customer").value=profile.name;const phoneInput=document.getElementById("phone");phoneInput.value=profile.phone;phoneInput.readOnly=true;}
function showRegistrationIfNeeded(){const profile=loadCustomerProfile();const gate=document.getElementById("registrationGate");if(profile){gate.classList.add("hidden");applyCustomerProfile(profile);showNotificationReminder();}else{gate.classList.remove("hidden");}}
function showNotificationReminder(){const banner=document.getElementById("notificationReminder");if(banner)banner.classList.remove("hidden");}
function hideNotificationReminder(){document.getElementById("notificationReminder")?.classList.add("hidden");}
document.getElementById("closeNotificationReminder")?.addEventListener("click",hideNotificationReminder);

async function restoreCustomerProfileFromServer(){
 const initData=window.Telegram?.WebApp?.initData;
 if(!initData)return;
 try{
  const response=await fetch(REGISTRATION_API+"/api/customer/profile",{
   method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({initData})
  });
  const result=await response.json().catch(()=>({}));
  if(!response.ok||!result.ok)return;
  if(!result.profile){
   localStorage.removeItem(PROFILE_KEY);
   showRegistrationIfNeeded();
   return;
  }
  const profile={name:String(result.profile.name||""),phone:String(result.profile.phone||result.phone||""),phoneVerified:Boolean(result.verified)};
  if(profile.phone&&profile.phoneVerified){
   if(profile.name.length>=2){
    localStorage.setItem(PROFILE_KEY,JSON.stringify(profile));
    showRegistrationIfNeeded();
   }else{
    localStorage.removeItem(PROFILE_KEY);
    document.getElementById("registrationName").value=profile.name;
    registrationPhoneInput.value=profile.phone;
    registrationPhoneWrap.classList.add("hidden");
    registrationPhoneInput.required=false;
    registrationVerifyPhone.classList.add("hidden");
    setPhoneVerificationStatus("✅ Номер уже подтверждён через Telegram. Осталось указать только имя.");
    showRegistrationIfNeeded();
   }
   return;
  }
  // The server's 24-hour phone retention has expired: clear the stale local verification too.
  localStorage.removeItem(PROFILE_KEY);
  document.getElementById("registrationName").value=profile.name;
  registrationPhoneWrap.classList.remove("hidden");
  registrationPhoneInput.value="";
  registrationPhoneInput.required=true;
  registrationVerifyPhone.classList.remove("hidden");
  setPhoneVerificationStatus("⏳ Срок подтверждения номера истёк. Подтвердите его через Telegram.");
  showRegistrationIfNeeded();
 }catch(error){reportNetworkFailure(error);console.warn("BROASTED profile restore failed:",String(error?.name||"Error"));}
}

const REGISTRATION_API="https://broasted-orders-api.j86dkqg8nm.workers.dev";
/* Connectivity feedback: preserve local checkout state and verify the API before hiding the warning. */
let connectivityBanner=null,connectivityRetryPromise=null;
function setConnectivityState(connected,message){
 if(connected){connectivityBanner?.classList.add("hidden");return;}
 if(!connectivityBanner){
  const style=document.createElement("style");
  style.textContent=".broasted-connectivity{position:fixed;z-index:1000;top:calc(env(safe-area-inset-top) + 10px);left:12px;right:12px;max-width:520px;margin:0 auto;padding:13px 14px;border:1px solid #8b3540;border-radius:14px;background:#28171a;color:#fff;box-shadow:0 8px 28px #0009;display:flex;align-items:center;gap:12px}.broasted-connectivity.hidden{display:none}.broasted-connectivity-copy{flex:1;min-width:0;font-size:13px;line-height:1.35}.broasted-connectivity-copy b{display:block;margin-bottom:3px}.broasted-connectivity button{flex:0 0 auto;border:0;border-radius:10px;padding:9px 11px;background:#e21b35;color:#111;font-weight:800;font-size:12px}.broasted-connectivity button:disabled{opacity:.6}";
  document.head.appendChild(style);
  connectivityBanner=document.createElement("div");
  connectivityBanner.className="broasted-connectivity hidden";
  connectivityBanner.setAttribute("role","status");
  connectivityBanner.setAttribute("aria-live","polite");
  connectivityBanner.innerHTML='<div class="broasted-connectivity-copy"><b>Нет подключения к интернету</b><span data-connectivity-message>Корзина и оформление сохранены на устройстве.</span></div><button type="button" data-connectivity-retry>Повторить</button>';
  document.body.appendChild(connectivityBanner);
  connectivityBanner.querySelector("[data-connectivity-retry]").addEventListener("click",retryConnectivity);
 }
 connectivityBanner.querySelector("[data-connectivity-message]").textContent=message||"Корзина и оформление сохранены на устройстве.";
 connectivityBanner.classList.remove("hidden");
}
function isNetworkFailure(error){
 return !navigator.onLine||error instanceof TypeError||/failed to fetch|networkerror|load failed|network request failed/i.test(String(error?.message||""));
}
function reportNetworkFailure(error){
 if(isNetworkFailure(error))setConnectivityState(false,"Нет подключения к интернету. Корзина и незавершённое оформление сохранены.");
}
async function retryConnectivity(){
 if(connectivityRetryPromise)return connectivityRetryPromise;
 if(!navigator.onLine){setConnectivityState(false,"Интернет всё ещё недоступен. Корзина и оформление сохранены.");return;}
 const button=connectivityBanner?.querySelector("[data-connectivity-retry]");
 const message=connectivityBanner?.querySelector("[data-connectivity-message]");
 if(button)button.disabled=true;
 if(message)message.textContent="Проверяем соединение с BROASTED…";
 connectivityRetryPromise=(async()=>{
  try{
   const response=await fetch(REGISTRATION_API+"/api/menu",{cache:"no-store"});
   const result=await response.json().catch(()=>({}));
   if(!response.ok||!result.ok)throw new Error(result.error||"Сервер пока не отвечает.");
   setConnectivityState(true);
   showToast("Подключение восстановлено","Обновляем меню и статусы заказов.");
   await Promise.allSettled([
    typeof loadSharedMenu==="function"?loadSharedMenu(true):Promise.resolve(),
    typeof restoreCustomerProfileFromServer==="function"?restoreCustomerProfileFromServer():Promise.resolve(),
    typeof syncServerOrderStatuses==="function"?syncServerOrderStatuses():Promise.resolve(),
    typeof syncCustomerOrderStatuses==="function"?syncCustomerOrderStatuses():Promise.resolve()
   ]);
  }catch(error){
   setConnectivityState(false,isNetworkFailure(error)?"Нет подключения к интернету. Корзина и оформление сохранены.":"Сервер BROASTED пока не отвечает. Нажми «Повторить» ещё раз.");
  }finally{
   connectivityRetryPromise=null;
   if(button)button.disabled=false;
  }
 })();
 return connectivityRetryPromise;
}
window.addEventListener("offline",()=>setConnectivityState(false,"Нет подключения к интернету. Корзина и оформление сохранены на устройстве."));
window.addEventListener("online",()=>{setConnectivityState(false,"Интернет появился. Проверяем доступность BROASTED…");retryConnectivity();});
if(!navigator.onLine)setConnectivityState(false,"Нет подключения к интернету. Корзина и оформление сохранены на устройстве.");

/* Checkout handler is registered early so later UI initialization cannot leave the button inert. */
let orderSubmissionInProgress=false;
const placeOrderButton=document.getElementById("placeOrder");
let demoPaymentResolver=null;
const demoPaymentFrame=document.getElementById("demoPaymentFrame");
function openDemoPayment(amount){
 const modal=document.getElementById("demoPaymentModal");
 const total=Math.max(0,Number(amount)||0);
 demoPaymentFrame.src="./demo-payment.html?amount="+encodeURIComponent(String(total));
 modal.classList.remove("hidden");
 return new Promise(resolve=>{demoPaymentResolver=resolve;});
}
function closeDemoPayment(success){
 document.getElementById("demoPaymentModal").classList.add("hidden");
 demoPaymentFrame.src="about:blank";
 const resolve=demoPaymentResolver;
 demoPaymentResolver=null;
 if(resolve)resolve(Boolean(success));
}
window.addEventListener("message",event=>{
 if(event.origin!==window.location.origin||event.source!==demoPaymentFrame.contentWindow)return;
 if(event.data?.type!=="BROASTED_DEMO_PAYMENT")return;
 if(event.data.status==="success")closeDemoPayment(true);
 else if(event.data.status==="failed"||event.data.status==="cancelled")closeDemoPayment(false);
});
document.getElementById("demoPaymentCancel")?.addEventListener("click",()=>closeDemoPayment(false));
placeOrderButton.addEventListener("click",async()=>{
 if(orderSubmissionInProgress)return;
 orderSubmissionInProgress=true;
 updateWorkStatus();
 try {

 if(!isRestaurantOpen()){alert("Сейчас ресторан закрыт. Приём заказов — ежедневно с 11:30 до 22:30 по московскому времени.");return;}
 let requestedPickupTime;try{requestedPickupTime=getRequestedPickupTime();}catch(error){alert(error.message);if(pickupTimeMode==="scheduled")document.getElementById("pickupTime").focus();return;}
 if(!Object.values(cart).some(x=>x>0)){alert("Добавьте блюда в корзину");return;}for(const [id,qty] of Object.entries(cart)){const stock=getStock(id);if(stock!==null&&qty>stock){alert((products.find(p=>String(p.id)===id)?.n||"Позиция")+" — доступно только "+stock+" шт. Обновите корзину.");return;}}
 if(mode==="delivery"&&namedAddresses.length===1){applyNamedAddress(0);}if(mode==="delivery"&&namedAddresses.length>1&&document.getElementById("savedAddressSelect").value===""){alert("У вас сохранено несколько адресов. Выберите, куда доставить заказ.");document.getElementById("savedAddressSelect").focus();return;}if(mode==="delivery"&&addressMode==="map"&&!await verifyMapDeliveryAddress()){alert(document.getElementById("mapAddressStatus")?.textContent||"Адрес на карте не подтверждён. Выбери дом ещё раз.");return;}if(mode==="delivery"&&addressMode==="manual"&&!await verifyManualDeliveryAddress()){alert(document.getElementById("mapAddressStatus")?.textContent||"Адрес не подтверждён. Проверь улицу и дом.");return;}if(mode==="delivery"&&(!selectedDeliveryPoint||!streetInput.value.trim()||!houseInput.value.trim())){alert(document.getElementById("mapAddressStatus")?.textContent||"Сначала отметь свой дом на карте и подтверди адрес.");return;}const lockedProfile=loadCustomerProfile();if(!lockedProfile||!lockedProfile.phone){alert("Номер телефона подтверждается через Telegram. Перезапустите приложение из бота.");return;}phone.value=lockedProfile.phone;phone.readOnly=true;if(!customer.value.trim()){alert("Заполните имя.");return;}
 const items=Object.entries(cart).filter(([id,qty])=>qty>0).map(([id,qty])=>{const product=products.find(x=>String(x.id)===String(id));if(!product)return null;return {id:Number(id),name:product.n||"Товар",price:Number(product.p)||0,qty};}).filter(Boolean);if(!items.length){alert("Не удалось найти товары из корзины. Обновите меню и добавьте товары заново.");cart={};updateCart();return;}
 const total=items.reduce((sum,item)=>sum+item.price*item.qty,0);
 const deliveryAddress=mode==="delivery"?{street:streetInput.value.trim(),house:houseInput.value.trim(),corpus:corpusInput.value.trim(),structure:structureInput.value.trim(),addressMode,streetId:selectedStreetId,houseId:selectedHouseId,deliveryProof:selectedDeliveryProof,entrance:entranceInput.value.trim(),floor:floorInput.value.trim(),apartment:apartmentInput.value.trim(),comment:deliveryCommentInput.value.trim()}:null;
 const orderAddress=mode==="delivery"?[deliveryAddress.street,"дом "+deliveryAddress.house,deliveryAddress.corpus?"корпус "+deliveryAddress.corpus:"",deliveryAddress.structure?"строение "+deliveryAddress.structure:"",deliveryAddress.entrance?"парадная "+deliveryAddress.entrance:"",deliveryAddress.floor?"этаж "+deliveryAddress.floor:"",deliveryAddress.apartment?"кв. "+deliveryAddress.apartment:""].filter(Boolean).join(", "):"";
 let serverOrderId="";
 const initData=window.Telegram?.WebApp?.initData;
 if(!initData){alert("Открой приложение через Telegram, чтобы отправить заказ.");return;}
 if(!(await openDemoPayment(total)))return;
 orderSubmissionInProgress=true;placeOrderButton.disabled=true;
 try{
  let idempotencyKey="";
  try {
   idempotencyKey=localStorage.getItem("broasted:order-idempotency-key")||"";
   if(!/^[A-Za-z0-9_-]{16,100}$/.test(idempotencyKey)){idempotencyKey=crypto.randomUUID();localStorage.setItem("broasted:order-idempotency-key",idempotencyKey);}
  } catch { idempotencyKey=crypto.randomUUID(); }
  const response=await fetch(REGISTRATION_API+"/api/orders",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({initData,idempotencyKey,customer:customer.value.trim(),phone:phone.value.trim(),address:orderAddress,deliveryAddress,deliveryPoint:selectedDeliveryPoint,comment:[comment.value.trim(),deliveryAddress?.comment||""].filter(Boolean).join(" · "),mode,pickupTime:requestedPickupTime,paymentMode:"demo",demoPaymentConfirmed:true,items:items.map(item=>({id:item.id,qty:item.qty}))})});
  const result=await response.json().catch(()=>({}));
  if(result.pendingNotification&&result.orderId){serverOrderId=result.orderId;window.__broastedOrderNotificationPending=true;}
  else if(!response.ok||!result.ok)throw new Error(result.error||"Сервер не смог отправить заказ.");
  else{serverOrderId=result.orderId;window.__broastedOrderNotificationPending=false;}
  if(serverOrderId){try{localStorage.removeItem("broasted:order-idempotency-key");}catch{}}
 }catch(error){
  const message=String(error?.message||"");
  if(message.includes("Сначала подтвердите свой номер через Telegram")){
   try{localStorage.removeItem(PROFILE_KEY);}catch{}
   document.getElementById("registrationName").value=customer.value.trim();
   showRegistrationIfNeeded();
   setPhoneVerificationStatus("⏳ Подтверждение номера истекло. Подтверди его прямо здесь через Telegram.");
   try{
    const verifiedPhone=await requestVerifiedPhone();
    if(verifiedPhone){
     registrationPhoneInput.value=verifiedPhone;
     registrationVerifyPhone.classList.add("hidden");
     setPhoneVerificationStatus("✅ Номер подтверждён. Вернись к оформлению и отправь заказ ещё раз.");
    }
   }catch(promptError){
    console.warn("BROASTED phone re-verification failed:",promptError);
    setPhoneVerificationStatus(promptError.message||"Не удалось подтвердить номер прямо в приложении.",true);
   }
  }else{
   reportNetworkFailure(error);
   alert("Заказ не отправлен. "+(message||"Проверь подключение и попробуй ещё раз."));
  }
  return;
 }
 const order={id:serverOrderId,createdAt:new Date().toLocaleString("ru-RU"),status:"Новый",mode,customer:customer.value.trim(),phone:phone.value.trim(),address:orderAddress,comment:[comment.value.trim(),deliveryAddress?.comment||""].filter(Boolean).join(" · "),deliveryPoint:selectedDeliveryPoint,items,total};
 try{localStorage.removeItem(CHECKOUT_DRAFT_KEY);}catch{}addOrderToAccountHistory(order);recordOrderedItems(items);for(const item of items){const stock=getStock(item.id);if(stock!==null)productStocks[String(item.id)]=Math.max(0,stock-item.qty);}saveStocks();cart={};updateCart();renderMenu();renderStockManager();document.getElementById("checkout").classList.add("hidden");
 showNotificationReminder();
 if(window.__broastedOrderNotificationPending){showToast("Заказ сохранён","Telegram пока не подтвердил доставку уведомления заведению. Не оформляйте его повторно — бот повторит отправку автоматически.");window.__broastedOrderNotificationPending=false;}else{showToast("Заказ отправлен","Ваш заказ поступил в BROASTED. Ожидайте подтверждения.");}await syncServerOrderStatuses();

 } catch(error) {
  console.error("BROASTED checkout error:",error);
  alert("Не удалось обработать заказ: "+(error?.message||"неизвестная ошибка"));
 } finally {
  orderSubmissionInProgress=false;updateWorkStatus();
 }
});


let currentAdminAccess=null;
async function adminApi(path,payload={}){
 const initData=window.Telegram?.WebApp?.initData;
 if(!initData)throw new Error("Открой приложение через Telegram.");
 let lastError;
 for(let attempt=0;attempt<3;attempt++){
  try{
   const response=await fetch(REGISTRATION_API+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({initData,...payload}),cache:"no-store"});
   const result=await response.json().catch(()=>({}));
   if(response.ok&&result.ok)return result;
   const error=new Error(result.error||"Не удалось выполнить запрос.");
   if(response.status<500&&response.status!==429)throw error;
   lastError=error;
  }catch(error){
   lastError=error;
   if(error instanceof Error&&/Доступ к админ-панели|Откройте приложение|Telegram ID/i.test(error.message))throw error;
  }
  if(attempt<2)await new Promise(resolve=>setTimeout(resolve,700*(attempt+1)));
 }
 throw lastError||new Error("Не удалось связаться с сервером.");
}
function downloadAdminFile(filename,content,type){
 const blob=new Blob([content],{type}),url=URL.createObjectURL(blob),link=document.createElement("a");
 link.href=url;link.download=filename;document.body.appendChild(link);link.click();link.remove();
 setTimeout(()=>URL.revokeObjectURL(url),1500);
}
let lastAdminExportData=null;
async function getAdminExport(){
 if(!currentAdminAccess?.owner)throw new Error("Экспорт доступен только владельцу.");
 const result=await adminApi("/api/admin/export");
 if(!result.export)throw new Error("Сервер не вернул данные экспорта.");
 lastAdminExportData=result.export;
 return lastAdminExportData;
}
document.getElementById("connectGoogleDrive")?.addEventListener("click",async event=>{
 const button=event.currentTarget,original=button.textContent;button.disabled=true;button.textContent="Открываем Google…";
 try{const result=await adminApi("/api/admin/google-drive/connect");if(!result.authUrl)throw new Error("Google не вернул ссылку авторизации.");window.location.href=result.authUrl;}
 catch(error){alert(error.message||"Не удалось подключить Google Drive.");button.disabled=false;button.textContent=original;}
});
document.getElementById("uploadGarSpb")?.addEventListener("click",async event=>{
 const button=event.currentTarget,original=button.textContent;
 if(!confirm("Загрузить официальный архив ГАР Санкт-Петербурга (78apt.zip) в корень Google Drive?"))return;
 button.disabled=true;button.textContent="Скачиваем и загружаем ГАР…";
 try{
  const result=await adminApi("/api/admin/google-drive/gar-spb");
  showToast("Архив ГАР загружен и проверен",result.name+" · "+(Number(result.sizeBytes)/1024/1024).toFixed(1)+" МБ");
  if(result.webViewLink)window.open(result.webViewLink,"_blank","noopener");
 }catch(error){alert(error.message||"Не удалось загрузить архив ГАР.");}
 finally{button.disabled=false;button.textContent=original;}
});
document.getElementById("inspectGarFolder")?.addEventListener("click",async event=>{
 const button=event.currentTarget,original=button.textContent,output=document.getElementById("garFolderResults");
 button.disabled=true;button.textContent="Читаем список файлов…";
 if(output){output.classList.remove("hidden");output.textContent="Запрашиваем метаданные папки Google Drive…";}
 try{
  const result=await adminApi("/api/admin/google-drive/list-folder",{folderId:"129nv0pbL59gws8NyPVNqsBSZKLkxtMKL"});
  const files=Array.isArray(result.files)?result.files:[];
  const lines=files.map(file=>{
   const size=file.size==null?"размер не указан":(Number(file.size)/1024/1024).toFixed(2)+" МБ";
   return (file.name||"(без имени)")+" · "+(file.mimeType||"тип неизвестен")+" · "+size;
  });
  const report="Файлов в папке: "+files.length+(result.truncated?" (список обрезан после лимита)":"")+"\n\n"+(lines.join("\n")||"Папка пуста или файлы не найдены.");
  if(output)output.textContent=report;
  showToast("Список файлов получен","Найдено файлов: "+files.length);
 }catch(error){
  if(output)output.textContent="Ошибка: "+(error.message||"Не удалось прочитать папку.");
  alert(error.message||"Не удалось прочитать папку Google Drive.");
 }finally{button.disabled=false;button.textContent=original;}
});
document.getElementById("inspectGarHeaders")?.addEventListener("click",async event=>{
 const button=event.currentTarget,original=button.textContent,output=document.getElementById("garFolderResults");
 button.disabled=true;button.textContent="Читаем первые 4 КБ…";
 if(output){output.classList.remove("hidden");output.textContent="Получаем только начальные байты таблиц ГАР…";}
 try{
  const result=await adminApi("/api/admin/google-drive/inspect-gar-headers",{folderId:"129nv0pbL59gws8NyPVNqsBSZKLkxtMKL"});
  const lines=[];
  for(const sample of (result.samples||[])){
   lines.push("=== "+sample.name+" ===");
   lines.push("Размер: "+(Number(sample.sizeBytes||0)/1024/1024).toFixed(2)+" МБ; прочитано: "+sample.sampleBytes+" байт");
   lines.push("HEX: "+sample.hex);
   lines.push("ТЕКСТОВЫЙ ФРАГМЕНТ:");
   lines.push(sample.textPreview||"(нет читаемого текста)");
   lines.push("");
  }
  if(output)output.textContent=lines.join("\n")||"Нет результатов диагностики.";
  showToast("Структура ГАР получена","Изучено таблиц: "+(result.inspected||0));
 }catch(error){
  if(output)output.textContent="Ошибка: "+(error.message||"Не удалось прочитать структуру ГАР.");
  alert(error.message||"Не удалось прочитать структуру ГАР.");
 }finally{button.disabled=false;button.textContent=original;}
});
document.getElementById("archiveGoogleDrive")?.addEventListener("click",async event=>{
 const button=event.currentTarget,original=button.textContent;button.disabled=true;button.textContent="Обновляем Excel…";
 try{const result=await adminApi("/api/admin/google-drive/archive");showToast("Excel-архив обновлён","Заказов: "+result.orders+" · строк: "+result.rows);}
 catch(error){alert(error.message||"Не удалось обновить Excel-архив.");}
 finally{button.disabled=false;button.textContent=original;}
});
document.getElementById("exportData")?.addEventListener("click",async event=>{
 const button=event.currentTarget,original=button.textContent;button.disabled=true;button.textContent="Готовим экспорт…";
 try{
  const data=await getAdminExport(),stamp=new Date().toISOString().slice(0,10);
  downloadAdminFile("broasted-export-"+stamp+".json",JSON.stringify(data,null,2),"application/json;charset=utf-8");
  showToast("Экспорт готов","Меню, настройки, фотографии и обезличенная история заказов сохранены в JSON.");
 }catch(error){alert(error.message||"Не удалось подготовить экспорт.");}
 finally{button.disabled=false;button.textContent=original;}
});
document.getElementById("exportOrdersCsv")?.addEventListener("click",async event=>{
 const button=event.currentTarget,original=button.textContent;button.disabled=true;button.textContent="Готовим CSV…";
 try{
  const data=lastAdminExportData||await getAdminExport();
  const columns=["order_id","created_at","status","mode","pickup_time","product_id","product_name","quantity","unit_price","line_total","order_total","payment_mode","payment_status"];
  const quote=value=>'"'+String(value??"").replace(/"/g,'""')+'"';
  const rows=[columns.join(",")];
  for(const order of data.orders||[]){
   for(const item of order.items||[])rows.push([
    order.orderId,order.createdAt,order.status,order.mode,order.pickupTime,item.id,item.name,item.qty,item.price,(Number(item.qty)||0)*(Number(item.price)||0),order.total,order.paymentMode,order.paymentStatus
   ].map(quote).join(","));
  }
  downloadAdminFile("broasted-orders-"+new Date().toISOString().slice(0,10)+".csv","\uFEFF"+rows.join("\r\n"),"text/csv;charset=utf-8");
  showToast("CSV готов","Таблица заказов сохранена без личных данных покупателей.");
 }catch(error){alert(error.message||"Не удалось подготовить CSV.");}
 finally{button.disabled=false;button.textContent=original;}
});
async function loadAdminContacts(){
 if(!currentAdminAccess?.allowed)return;
 const list=document.getElementById("adminContactsList");
 try{
  const result=await adminApi("/api/admin/contacts");
  const isOwner=!!currentAdminAccess?.owner,isAdmin=currentAdminAccess?.role==="admin";
  list.innerHTML=result.contacts.length?result.contacts.map(item=>{
   const self=String(item.telegramId)===String(currentAdminAccess?.telegramId||"");
   const canManageTarget=!self&&!item.primaryOwner&&(isOwner||(isAdmin&&item.role==="seller"));
   const roleOptions=isOwner
    ? '<option value="seller" '+(item.role==="seller"?"selected":"")+'>Продавец</option><option value="admin" '+(item.role==="admin"?"selected":"")+'>Администратор</option><option value="owner" '+(item.role==="owner"?"selected":"")+'>Владелец</option>'
    : '<option value="seller" '+(item.role==="seller"?"selected":"")+'>Продавец</option><option value="admin" '+(item.role==="admin"?"selected":"")+'>Администратор</option>';
   const roleControl=canManageTarget?'<select class="field" data-admin-role="'+safeText(item.telegramId)+'">'+roleOptions+'</select>':'<span class="muted" style="font-size:12px;padding:8px">'+(item.role==="owner"?"Владелец":item.role==="seller"?"Продавец":"Администратор")+(self?" · ваша должность":"")+'</span>';
   const labelControls=(isOwner||isAdmin)?'<input class="field" maxlength="40" aria-label="Подпись сотрудника" placeholder="Подпись сотрудника" value="'+safeText(item.label||"")+'" data-admin-label-input="'+safeText(item.telegramId)+'" style="flex:1;min-width:130px"><button class="chip" type="button" data-save-admin-label="'+safeText(item.telegramId)+'">Сохранить подпись</button>':'';
   const removeControl=canManageTarget?'<button class="chip" type="button" data-remove-admin-id="'+safeText(item.telegramId)+'" style="color:#ff6675;border-color:#a83242">Удалить</button>':'';
   return '<div class="row" style="align-items:center;gap:8px;flex-wrap:wrap;padding:9px 0;border-bottom:1px solid var(--line)"><div style="min-width:100px;flex:1"><b>'+safeText(item.label||"Без подписи")+'</b><div class="muted" style="font-size:12px">ID: '+safeText(item.telegramId)+'</div></div>'+roleControl+labelControls+removeControl+'</div>';
  }).join(""):'<p class="muted">Пока никого не добавили.</p>';
 }catch(error){list.innerHTML='<p class="muted">'+safeText(error.message)+'</p>';}
}
function enforceStaffTabAccess(canManageStaff){
 if(canManageStaff)return;
 document.getElementById("adminStaffTab")?.remove();
 document.querySelector('[data-admin-screen="staff"]')?.remove();
}
async function initAdminAccess(){
 const toggle=document.getElementById("toggleAdmin"),panel=document.getElementById("adminPanel"),manager=document.getElementById("adminAccessManager");
 toggle.classList.add("hidden");panel.classList.add("hidden");
 try{
  const result=await adminApi("/api/admin/access");
  currentAdminAccess=result;
  document.getElementById("adminExportControls")?.classList.toggle("hidden",!result.owner);
  toggle.classList.remove("hidden");
  toggle.textContent=result.owner?"Панель владельца":result.role==="seller"?"Панель продавца":"Панель администратора";
  const seller=result.role==="seller";
  const canManageStaff=!!result.owner||result.role==="admin";
  const ownerRoleOption=document.querySelector("#newStaffRole [data-owner-role]");if(ownerRoleOption)ownerRoleOption.hidden=!result.owner;const adminRoleOption=document.querySelector("#newStaffRole [data-admin-assign]");if(adminRoleOption)adminRoleOption.hidden=!result.owner;const newRoleSelect=document.getElementById("newStaffRole");if(newRoleSelect)newRoleSelect.value=result.owner?"admin":"seller";
  const canEditLabels=canManageStaff;
  enforceStaffTabAccess(canManageStaff);
  document.getElementById("staffAddControls")?.classList.toggle("hidden",!canManageStaff);
  document.getElementById("staffManagementNote")?.classList.toggle("hidden",!canManageStaff);
  document.getElementById("adminAccessManager")?.classList.toggle("hidden",!canManageStaff);
  document.getElementById("adminStaffTab")?.classList.toggle("hidden",!canManageStaff);
  document.getElementById("adminTelegramLabelInput")?.classList.toggle("hidden",!canManageStaff);
  document.querySelectorAll("[data-admin-tab]").forEach(tab=>tab.classList.toggle("hidden",seller&&!["orders","stock","stop"].includes(tab.dataset.adminTab)));
  document.getElementById("staffNoOwnerNote").classList.add("hidden");
 }catch(error){currentAdminAccess=null;enforceStaffTabAccess(false);}
}
document.getElementById("addAdminTelegramId").onclick=async()=>{
 const input=document.getElementById("adminTelegramIdInput"),labelInput=document.getElementById("adminTelegramLabelInput"),roleInput=document.getElementById("newStaffRole"),telegramId=input.value.trim(),label=labelInput.value.trim(),role=currentAdminAccess?.owner?(roleInput?.value||"admin"):"seller";
 if(!telegramId){alert("Введи Telegram ID.");return;}
 try{await adminApi("/api/admin/contacts",{action:"add",telegramId,label,role});input.value="";labelInput.value="";if(roleInput)roleInput.value=currentAdminAccess?.owner?"admin":"seller";await loadAdminContacts();showToast("Доступ добавлен",role==="owner"?"Назначен владелец.":"Сотрудник сможет открыть панель через своего Telegram-бота.");}
 catch(error){alert(error.message||"Не удалось добавить администратора.");}
};
document.getElementById("adminContactsList").addEventListener("change",async event=>{
 const roleSelect=event.target.closest("[data-admin-role]");if(!roleSelect)return;
 try{await adminApi("/api/admin/contacts",{action:"role",telegramId:roleSelect.dataset.adminRole,role:roleSelect.value});showToast("Роль изменена",roleSelect.value==="seller"?"Продавец":"Администратор");}
 catch(error){alert(error.message||"Не удалось изменить роль.");await loadAdminContacts();}
});
document.getElementById("adminContactsList").addEventListener("click",async event=>{
 const saveButton=event.target.closest("[data-save-admin-label]");
 if(saveButton){
  const telegramId=saveButton.dataset.saveAdminLabel,input=document.querySelector('[data-admin-label-input="'+CSS.escape(telegramId)+'"]'),label=input?.value.trim()||"";
  try{await adminApi("/api/admin/contacts",{action:"label",telegramId,label});await loadAdminContacts();showToast("Подпись сохранена",label||"Подпись очищена");}
  catch(error){alert(error.message||"Не удалось сохранить подпись.");}
  return;
 }
 const button=event.target.closest("[data-remove-admin-id]");if(!button)return;
 const telegramId=button.dataset.removeAdminId;if(!confirm("Убрать доступ для Telegram ID "+telegramId+"?"))return;
 try{
  await adminApi("/api/admin/contacts",{action:"remove",telegramId});
  button.closest(".row")?.remove();
  const list=document.getElementById("adminContactsList");
  if(!list.querySelector("[data-remove-admin-id]"))list.innerHTML='<p class="muted">Пока никого не добавили.</p>';
  showToast("Доступ удалён",telegramId);
 }
 catch(error){alert(error.message||"Не удалось удалить доступ.");}
});
async function syncServerOrderStatuses(){
 const webApp=window.Telegram?.WebApp;
 if(!webApp?.initData)return;
 try{
  const response=await fetch(REGISTRATION_API+"/api/admin/orders",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({initData:webApp.initData})});
  const result=await response.json().catch(()=>({}));
  if(!response.ok||!result.ok||!Array.isArray(result.orders))return;
  serverOrders=result.orders.filter(order=>order).sort((a,b)=>String(b.createdAt||"").localeCompare(String(a.createdAt||"")));
  updateAdminBadge();renderAdmin();syncOrderAlarm();
 }catch(error){reportNetworkFailure(error);/* Retry on the next refresh. */}
}

async function openLinkedServerOrder(){
 const webApp=window.Telegram?.WebApp;
 const startParam=webApp?.initDataUnsafe?.start_param||new URLSearchParams(location.search).get("startapp")||"";
 if(!startParam.startsWith("order_"))return;
 const navigation=performance.getEntriesByType?.("navigation")?.[0];
 if(navigation?.type==="reload")return;
 const orderId=startParam.slice(6);
 try{
  if(!webApp?.initData)throw new Error("Откройте заказ через Telegram.");
  // A deep link may run before the initial admin-access check finishes.
  // Resolve the access state here instead of treating a pending check as a denial.
  if(!currentAdminAccess?.allowed){
   const access=await adminApi("/api/admin/access");
   currentAdminAccess=access;
   document.getElementById("adminExportControls")?.classList.toggle("hidden",!access.owner);
   const toggle=document.getElementById("toggleAdmin");
   const canManageStaff=!!access.owner||access.role==="admin";
   const ownerRoleOption=document.querySelector("#newStaffRole [data-owner-role]");if(ownerRoleOption)ownerRoleOption.hidden=!access.owner;const adminRoleOption=document.querySelector("#newStaffRole [data-admin-assign]");if(adminRoleOption)adminRoleOption.hidden=!access.owner;const newRoleSelect=document.getElementById("newStaffRole");if(newRoleSelect)newRoleSelect.value=access.owner?"admin":"seller";
   enforceStaffTabAccess(canManageStaff);
   if(toggle){toggle.classList.remove("hidden");toggle.textContent=access.owner?"Панель владельца":access.role==="seller"?"Панель продавца":"Панель администратора";}
   document.getElementById("adminAccessManager")?.classList.toggle("hidden",!canManageStaff);
   document.getElementById("adminStaffTab")?.classList.toggle("hidden",!canManageStaff);
   document.getElementById("staffAddControls")?.classList.toggle("hidden",!canManageStaff);
   document.getElementById("staffManagementNote")?.classList.toggle("hidden",!canManageStaff);
   document.getElementById("adminTelegramLabelInput")?.classList.toggle("hidden",!canManageStaff);
   document.querySelectorAll("[data-admin-tab]").forEach(tab=>tab.classList.toggle("hidden",access.role==="seller"&&!["orders","stock","stop"].includes(tab.dataset.adminTab)));
   document.getElementById("staffNoOwnerNote")?.classList.add("hidden");
  }
  if(!currentAdminAccess?.allowed)throw new Error("У этого аккаунта нет доступа к административной панели.");
  const response=await fetch(REGISTRATION_API+"/api/admin/order",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({initData:webApp.initData,orderId})});
  const result=await response.json().catch(()=>({}));
  if(!response.ok||!result.ok)throw new Error(result.error||"Не удалось загрузить заказ.");
  const panel=document.getElementById("adminPanel");
  panel.classList.remove("hidden");
  openAdminTab("orders");
  serverOrders=serverOrders.filter(order=>String(order.orderId)!==String(orderId));
  serverOrders.unshift(result.order);
  renderAdmin();
  updateAdminBadge();
  setTimeout(()=>{
   const card=document.getElementById("order-card-"+orderId);
   if(card){card.scrollIntoView({behavior:"smooth",block:"center"});card.classList.add("order-highlight");setTimeout(()=>card.classList.remove("order-highlight"),2600);}
  },180);
 }catch(error){
  showToast("Не удалось открыть заказ",error.message||"Проверь доступ к админ-панели.");
 }
}

const registrationForm=document.getElementById("registrationForm"),
 registrationPhoneWrap=document.getElementById("registrationPhoneWrap"),
 registrationPhoneInput=document.getElementById("registrationPhone"),
 phoneVerificationStatus=document.getElementById("phoneVerificationStatus"),
 registrationSubmit=document.getElementById("registrationSubmit"),
  registrationVerifyPhone=document.getElementById("registrationVerifyPhone");
let phoneVerificationRunning=false;
function setPhoneVerificationStatus(message,isError=false){
  phoneVerificationStatus.textContent=message;
  phoneVerificationStatus.style.color=isError?"#ff6675":"#ff8b98";
}
async function requestVerifiedPhone(){
 const webApp=window.Telegram?.WebApp,initData=webApp?.initData;
 if(!initData)throw new Error("Открой приложение через Telegram, а не в Safari.");
 const checkStatus=async()=>{
  const response=await fetch(REGISTRATION_API+"/api/phone-status",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({initData})});
  const result=await response.json().catch(()=>({}));
  if(!response.ok||!result.ok)throw new Error(result.error||"Не удалось проверить номер.");
  return result;
 };
 const existing=await checkStatus();
 if(existing.verified&&existing.phone)return existing.phone;
 if(typeof webApp.requestContact!=="function")throw new Error("Эта версия Telegram не поддерживает подтверждение номера из приложения. Обнови Telegram и попробуй снова.");
 setPhoneVerificationStatus("Telegram откроет системный запрос на передачу номера. Подтверди его.");
 const granted=await new Promise(resolve=>{
  let settled=false;
  const finish=value=>{if(settled)return;settled=true;resolve(Boolean(value));};
  try{webApp.requestContact(finish);}catch(error){finish(false);}
  setTimeout(()=>finish(false),120000);
 });
 if(!granted)throw new Error("Передача номера отменена. Нажми «Подтвердить номер через Telegram» и разреши отправку контакта.");
 setPhoneVerificationStatus("⏳ Номер отправлен боту. Завершаем подтверждение…");
 for(let attempt=0;attempt<30;attempt++){
  const result=await checkStatus();
  if(result.verified&&result.phone)return result.phone;
  await new Promise(resolve=>setTimeout(resolve,2000));
 }
 throw new Error("Telegram отправил контакт, но сервер ещё не получил подтверждение. Попробуй нажать кнопку ещё раз.");
}
registrationVerifyPhone.addEventListener("click",async()=>{
 if(phoneVerificationRunning)return;
 phoneVerificationRunning=true;
 registrationVerifyPhone.disabled=true;
 const oldText=registrationVerifyPhone.textContent;
 registrationVerifyPhone.textContent="Ожидаем Telegram…";
 try{
  const phone=String(await requestVerifiedPhone()).trim();
  if(!phone)throw new Error("Telegram не вернул номер телефона.");
  registrationPhoneInput.value=phone;
  registrationVerifyPhone.classList.add("hidden");
  setPhoneVerificationStatus("✅ Номер подтверждён. Осталось указать имя и нажать «Зарегистрироваться».");
 }catch(error){setPhoneVerificationStatus(error.message||"Не удалось подтвердить номер.",true);}
 finally{phoneVerificationRunning=false;registrationVerifyPhone.disabled=false;registrationVerifyPhone.textContent=oldText;}
});
registrationForm.addEventListener("submit",async event=>{
 event.preventDefault();
 if(phoneVerificationRunning)return;
 const name=document.getElementById("registrationName").value.trim();
 if(name.length<2){alert("Укажи имя (не менее двух символов).");return;}
 const initData=window.Telegram?.WebApp?.initData;
 phoneVerificationRunning=true;
 registrationSubmit.disabled=true;
 registrationSubmit.textContent="Ожидаем подтверждение…";
 try{
  setPhoneVerificationStatus("Проверяем подтверждение Telegram…");
  const phone=String(await requestVerifiedPhone()).trim();
  if(!phone)throw new Error("Telegram не вернул подтверждённый номер. Открой чат с ботом и отправь свой контакт.");
  const profileResponse=await fetch(REGISTRATION_API+"/api/customer/profile",{
   method:"POST",headers:{"Content-Type":"application/json"},
   body:JSON.stringify({initData,name})
  });
  const profileResult=await profileResponse.json().catch(()=>({}));
  if(!profileResponse.ok||!profileResult.ok)throw new Error(profileResult.error||"Не удалось сохранить профиль на сервере.");
  const profile={name,phone,phoneVerified:true};
  try{localStorage.setItem(PROFILE_KEY,JSON.stringify(profile));}
  catch{throw new Error("Не удалось сохранить профиль на этом устройстве.");}
  registrationPhoneInput.value=phone;
  showRegistrationIfNeeded();
  showNotificationReminder();
  showToast("Телефон подтверждён","Регистрация завершена. Добро пожаловать в BROASTED!");
 }catch(error){
  setPhoneVerificationStatus(error.message||"Не удалось подтвердить номер.",true);
  registrationSubmit.textContent="Повторить запрос";
 }finally{
  phoneVerificationRunning=false;
  registrationSubmit.disabled=false;
  if(!document.getElementById("registrationGate").classList.contains("hidden"))
   registrationSubmit.textContent="Зарегистрироваться";
 }
});
function updateRegistrationPhoneMode(){
 registrationPhoneWrap.classList.add("hidden");
 registrationPhoneInput.required=false;
 phoneVerificationStatus.textContent="Номер телефона подтверждается через Telegram и подставляется автоматически.";
}
updateRegistrationPhoneMode();
showRegistrationIfNeeded();
restoreCustomerProfileFromServer();

// Keep the Mini App in sync while the customer switches to the bot to share their contact.
// This lets the registration finish as soon as Telegram delivers the verified contact.
let phoneStatusWatchTimer=null;
const phoneStatusWatchStartedAt=Date.now();
async function refreshVerifiedPhoneFromTelegram(){
 if(phoneVerificationRunning||document.getElementById("registrationGate").classList.contains("hidden"))return;
 const initData=window.Telegram?.WebApp?.initData;
 if(!initData)return;
 try{
  const response=await fetch(REGISTRATION_API+"/api/phone-status",{
   method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({initData})
  });
  const result=await response.json().catch(()=>({}));
  if(!response.ok||!result.ok)return;
  if(result.verified){
   if(result.phone)registrationPhoneInput.value=result.phone;
   registrationVerifyPhone.classList.add("hidden");
   registrationPhoneWrap.classList.add("hidden");
   registrationPhoneInput.required=false;
   setPhoneVerificationStatus(result.phone
    ? "✅ Номер подтверждён. Осталось указать имя."
    : "⚠️ Подтверждение найдено, но номер не сохранён. Нажмите «Зарегистрироваться» — бот запросит контакт повторно.");
   if(phoneStatusWatchTimer){clearInterval(phoneStatusWatchTimer);phoneStatusWatchTimer=null;}
  }else if(!phoneVerificationStatus.textContent||phoneVerificationStatus.textContent.includes("Сначала подтвердите аккаунт")){
   setPhoneVerificationStatus("Откройте чат с @BroastedZakaz_bot и нажмите «Поделиться моим номером». После подтверждения регистрация продолжится автоматически.");
  }
 }catch(error){
  console.warn("BROASTED phone status check failed:",error);
 }
}
function stopPhoneStatusWatch(){
 if(phoneStatusWatchTimer){clearInterval(phoneStatusWatchTimer);phoneStatusWatchTimer=null;}
}
function startPhoneStatusWatch(){
 if(phoneStatusWatchTimer||document.getElementById("registrationGate").classList.contains("hidden"))return;
 refreshVerifiedPhoneFromTelegram();
 phoneStatusWatchTimer=setInterval(()=>{
  if(document.getElementById("registrationGate").classList.contains("hidden")||
     Date.now()-phoneStatusWatchStartedAt>5*60*1000){stopPhoneStatusWatch();return;}
  if(document.visibilityState==="visible")refreshVerifiedPhoneFromTelegram();
 },12000);
}
document.addEventListener("visibilitychange",()=>{
 if(document.visibilityState==="visible")refreshVerifiedPhoneFromTelegram();
});
window.addEventListener("focus",refreshVerifiedPhoneFromTelegram);
startPhoneStatusWatch();
const avatarSessionSeed=(Date.now()^Math.floor(Math.random()*4294967295))>>>0;function defaultAvatarData(){const id=appIdentity()+":"+avatarSessionSeed;let hash=2166136261;for(let i=0;i<id.length;i++){hash^=id.charCodeAt(i);hash=Math.imul(hash,16777619);}const foods=["🍗","🍔","🍟","🌮","🍕","🥤","🍩","🍿","🥪","🧁","🍦","🥨"];const palettes=[["#ffcf55","#ff7b54"],["#8ee3c1","#25a887"],["#ff9fc4","#e85d8f"],["#a9c8ff","#648de5"],["#ffd28b","#ed9145"],["#c8ed83","#78b84b"],["#d7b6ff","#9870dc"],["#ffaaa0","#e66d65"],["#9ee8ee","#4db9c7"],["#ffe68a","#e8b83f"],["#ffc2a1","#ef875f"],["#b9d8ff","#739fe0"]];const n=hash>>>0,p=palettes[n%palettes.length],food=foods[(n>>>4)%foods.length],sparkles='<path d="M17 25l2 5 5 2-5 2-2 5-2-5-5-2 5-2z M80 18l2 5 5 2-5 2-2 5-2-5-5-2 5-2z M82 75l2 4 4 2-4 2-2 4-2-4-4-2 4-2z" fill="#fff" opacity=".95"/>';const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="'+p[0]+'"/><stop offset="1" stop-color="'+p[1]+'"/></linearGradient></defs><circle cx="50" cy="50" r="49" fill="url(#bg)"/>'+sparkles+'<circle cx="50" cy="50" r="34" fill="#fff8e9"/><text x="50" y="58" text-anchor="middle" font-size="43" font-family="Apple Color Emoji,Segoe UI Emoji,Noto Color Emoji,sans-serif">'+food+'</text><circle cx="39" cy="72" r="2.5" fill="#55352d"/><circle cx="61" cy="72" r="2.5" fill="#55352d"/><path d="M42 79 Q50 87 58 79" fill="none" stroke="#e66b59" stroke-width="3.5" stroke-linecap="round"/><circle cx="31" cy="77" r="4" fill="#ff9d9b" opacity=".75"/><circle cx="69" cy="77" r="4" fill="#ff9d9b" opacity=".75"/></svg>';return "data:image/svg+xml;charset=UTF-8,"+encodeURIComponent(svg);}function renderAccountAvatar(){const shown=defaultAvatarData(),avatar=document.getElementById("accountAvatar");avatar.innerHTML='<img alt="Аватар профиля" src="'+shown+'">';renderAccountButton(shown);}function renderAccountButton(src=null){const button=document.getElementById("openAccount"),profile=loadCustomerProfile();src=src||defaultAvatarData();button.innerHTML='<img alt="Аватар профиля" src="'+src+'" style="display:block;width:100%;height:100%;object-fit:cover;border-radius:50%">';button.title=profile?.name?("Личный кабинет: "+profile.name):"Личный кабинет";button.setAttribute("aria-label",button.title);}

function accountEscape(value){const node=document.createElement("div");node.textContent=String(value??"");return node.innerHTML;}
function renderAccountHistory(){const root=document.getElementById("accountOrderHistory"),visible=accountHistoryOrders.filter(order=>accountHistoryIds.includes(order.id)).slice().reverse();if(!visible.length){root.innerHTML='<p class="muted">История заказов пуста. Оформите заказ — он появится здесь.</p>';return;}root.innerHTML=visible.map(order=>{const label=({pending:"Ожидает подтверждения",accepted:"Принят",preparing:"Готовится",ready:"Готов",courier:"Передан курьеру",completed:order.mode==="delivery"?"Доставлен":"Выдан",cancelled:"Отменён"})[order.status]||order.status||"Новый";const history=Array.isArray(order.statusHistory)?order.statusHistory:[];const timeline=history.length?'<div class="muted" style="margin-top:7px">'+history.map(event=>accountEscape(({accepted:"Принят",preparing:"Готовится",ready:"Готов",courier:"Передан курьеру",completed:order.mode==="delivery"?"Доставлен":"Выдан",cancelled:"Отменён"})[event.status]||event.status)+' · '+accountEscape(new Date(event.at).toLocaleString("ru-RU"))).join("<br>")+'</div>':"";return '<div class="account-order"><div class="account-order-top"><b>'+accountEscape(order.id)+'</b><span>'+accountEscape(order.createdAt||"")+'</span></div><div class="muted" style="margin-top:6px">'+(order.mode==="delivery"?"Доставка":"Самовывоз")+(order.pickupTime&&order.pickupTime!=="ASAP"?' · Приготовить к '+accountEscape(order.pickupTime):' · Как можно скорее')+' · <b>'+accountEscape(label)+'</b></div>'+timeline+'<div class="account-order-items">'+(Array.isArray(order.items)?order.items.map(item=>accountEscape(item.name)+" × "+Number(item.qty||0)).join("<br>"):"")+'</div><div style="text-align:right;margin-top:8px;font-weight:800">'+money(order.total||0)+'</div><div class="account-order-actions"><button type="button" data-repeat-order="'+accountEscape(order.id)+'">Повторить заказ</button><button type="button" data-hide-order="'+accountEscape(order.id)+'">Удалить из истории</button></div></div>';}).join("");}
document.getElementById("accountOrderHistory").addEventListener("click",async event=>{const remove=event.target.closest("[data-hide-order]");if(remove){const id=remove.dataset.hideOrder;if(!confirm("Убрать этот заказ только из вашей истории? В админ-панели он останется."))return;accountHistoryIds=accountHistoryIds.filter(value=>value!==id);accountHistoryOrders=accountHistoryOrders.filter(value=>value.id!==id);saveAccountHistoryIds();saveAccountHistoryOrders();renderAccountHistory();showToast("Заказ скрыт из истории","В админ-панели заказ сохранён.");return;}const repeat=event.target.closest("[data-repeat-order]");if(!repeat)return;const order=accountHistoryOrders.find(item=>item.id===repeat.dataset.repeatOrder);if(!order)return;await syncSharedStopList();let added=0,skipped=[];for(const item of order.items||[]){let product=products.find(value=>item.id!=null&&String(value.id)===String(item.id));const itemName=String(item.name||item.n||"").trim().toLocaleLowerCase("ru-RU");if(!product&&itemName){const matches=products.filter(value=>String(value.n||"").trim().toLocaleLowerCase("ru-RU")===itemName);if(matches.length===1)product=matches[0];else if(matches.length>1){const details=value=>[value.d,value.composition].map(part=>String(part||"").trim().toLocaleLowerCase("ru-RU")).filter(Boolean).join("|");const oldDetails=details(item);if(oldDetails)product=matches.find(value=>details(value)===oldDetails);}}if(!product){skipped.push(item.name||item.n||"Позиция (не удалось определить вариант)");continue;}if(isProductStopped(product.id)){skipped.push(product.n+" (в стоп-листе)");continue;}const stock=getStock(product.id),current=cart[String(product.id)]||0,requested=Number(item.qty)||0,allowed=stock===null?requested:Math.max(0,Math.min(requested,stock-current));if(allowed>0){cart[String(product.id)]=current+allowed;added+=allowed;}if(allowed<requested)skipped.push(product.n);}if(!added){alert("Не удалось повторить заказ: все позиции отсутствуют или закончились.");return;}updateCart();renderMenu();document.getElementById("accountModal").classList.add("hidden");checkout.classList.remove("hidden");renderPickupTimeOptions();checkout.scrollIntoView({behavior:"smooth",block:"start"});showToast("Заказ повторён",added+" шт. добавлено в корзину"+(skipped.length?". Пропущено: "+skipped.join(", "):"."));});
const DISMISSED_ORDER_NOTICES_KEY="broasted_dismissed_order_notices_v1";
function getDismissedOrderNotices(){try{return JSON.parse(localStorage.getItem(DISMISSED_ORDER_NOTICES_KEY)||"[]").map(String);}catch{return [];}}
function dismissOrderNotice(orderId){try{const ids=new Set(getDismissedOrderNotices());ids.add(String(orderId));localStorage.setItem(DISMISSED_ORDER_NOTICES_KEY,JSON.stringify([...ids].slice(-100)));}catch{}}
function isTerminalOrderStatus(status){return ["completed","cancelled"].includes(String(status||"").toLowerCase());}
function getVisibleActiveOrder(){
 const orders=accountHistoryOrders.filter(order=>accountHistoryIds.includes(order.id));
 const dismissed=getDismissedOrderNotices();
 for(let i=orders.length-1;i>=0;i--)if(!dismissed.includes(String(orders[i].id))&&!isTerminalOrderStatus(orders[i].status))return orders[i];
 for(let i=orders.length-1;i>=0;i--)if(isTerminalOrderStatus(orders[i].status)&&!dismissed.includes(String(orders[i].id)))return orders[i];
 return null;
}
function accountOrderStatusLabel(status,mode){return ({pending:"Ожидает подтверждения",accepted:"Принят рестораном",preparing:"Готовится",ready:"Готов",courier:"Передан курьеру",completed:mode==="delivery"?"Заказ доставлен":"Заказ выдан",cancelled:"Заказ отменён"})[status]||status||"Статус уточняется";}
function renderActiveOrderBar(){
 const button=document.getElementById("openCart"),active=getVisibleActiveOrder(),hasCart=Object.values(cart).some(q=>q>0);if(!button)return;
 const tracking=Boolean(active&&!hasCart);button.classList.toggle("order-tracking-trigger",tracking);
 const label=document.getElementById("orderTrackingLabel"),action=document.getElementById("orderTrackingAction");
 if(label){label.classList.toggle("hidden",!tracking);if(tracking){label.querySelector("small").textContent="🍗 ВАШ ЗАКАЗ · "+active.id;label.querySelector("b").textContent=accountOrderStatusLabel(active.status,active.mode);}}
 if(action)action.classList.toggle("hidden",!tracking);
 const chicken=button.querySelector(".cart-chicken"),snow=button.querySelector(".cart-snowdrift"),tracks=button.querySelector(".cart-tracks"),cartText=button.querySelector("#count")?.parentElement,sum=button.querySelector("#sum");
 [chicken,snow,tracks,cartText,sum].forEach(node=>{if(node)node.classList.toggle("hidden",tracking);});
}
function renderActiveOrderPanel(orderOverride){const root=document.getElementById("activeOrderPanel"),order=orderOverride||getVisibleActiveOrder();if(!root||!order)return;const history=Array.isArray(order.statusHistory)?order.statusHistory:[];const timeline=history.length?'<div class="order-tracking-timeline">'+history.map(event=>'<div><span>'+accountEscape(accountOrderStatusLabel(event.status,order.mode))+'</span><small>'+accountEscape(event.at?new Date(event.at).toLocaleString("ru-RU"):"")+'</small></div>').join("")+'</div>':"";root.innerHTML='<div class="order-tracking-head"><div><div class="section">🍗 Ваш заказ</div><div class="muted">№ '+accountEscape(order.id)+'</div></div><button type="button" class="product-modal-close" id="closeActiveOrder" aria-label="Закрыть статус заказа">×</button></div><div class="order-tracking-status">'+accountEscape(accountOrderStatusLabel(order.status,order.mode))+'</div><p class="muted">Статус обновляется автоматически.</p>'+timeline+'<div class="row"><span>Сумма заказа</span><b>'+money(order.total||0)+'</b></div><div class="muted" style="margin-top:8px">'+(order.mode==="delivery"?"Доставка":"Самовывоз")+'</div>';document.getElementById("closeActiveOrder")?.addEventListener("click",()=>{root.classList.add("hidden");dismissOrderNotice(order.id);renderActiveOrderBar();});}
async function syncCustomerOrderStatuses(){const initData=window.Telegram?.WebApp?.initData;if(!initData)return;try{const response=await fetch(REGISTRATION_API+"/api/customer/orders",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({initData,orderIds:accountHistoryIds})});const result=await response.json().catch(()=>({}));if(!response.ok||!result.ok||!Array.isArray(result.orders))return;let changed=false;for(const serverOrder of result.orders){const id=String(serverOrder.orderId||"");if(!id)continue;let local=accountHistoryOrders.find(order=>order.id===id);if(!local)continue;local.status=serverOrder.status||local.status;local.statusUpdatedAt=serverOrder.statusUpdatedAt||local.statusUpdatedAt;local.statusHistory=Array.isArray(serverOrder.statusHistory)?serverOrder.statusHistory:local.statusHistory; if(!accountHistoryIds.includes(id))accountHistoryIds.push(id);changed=true;}if(changed){saveAccountHistoryIds();saveAccountHistoryOrders();renderAccountHistory();}renderActiveOrderBar();if(!document.getElementById("activeOrderPanel").classList.contains("hidden"))renderActiveOrderPanel();}catch(error){reportNetworkFailure(error);/* A later refresh will retry. */}}
function openAccount(){const profile=loadCustomerProfile()||{};document.getElementById("animationsToggle").checked=animationsEnabled();document.getElementById("accountName").value=profile.name||"";document.getElementById("accountPhone").value=profile.phone||"";renderAccountAvatar();renderAccountHistory();document.getElementById("accountModal").classList.remove("hidden");syncCustomerOrderStatuses();}
renderAccountButton();
document.getElementById("refreshCustomerOrders").onclick=()=>syncCustomerOrderStatuses();
syncCustomerOrderStatuses();
setInterval(()=>syncCustomerOrderStatuses(),15000);
document.getElementById("animationsToggle").addEventListener("change",event=>{const enabled=event.target.checked;try{localStorage.setItem(BROASTED_ANIMATIONS_KEY,String(enabled));}catch{}applyAnimationPreference(enabled);}); document.getElementById("openAccount").onclick=openAccount;
document.getElementById("closeAccount").onclick=()=>document.getElementById("accountModal").classList.add("hidden");
document.getElementById("accountModal").addEventListener("click",e=>{if(e.target.id==="accountModal")document.getElementById("accountModal").classList.add("hidden");});
document.getElementById("deleteAccount").onclick=async()=>{if(!confirm("Удалить профиль, личные данные и историю заказов из основной базы? Это действие необратимо. Заказы, уже сохранённые в отдельном архиве Google Диска, останутся там вместе с телефоном, именем и Telegram ID."))return;const button=document.getElementById("deleteAccount"),original=button.textContent,initData=window.Telegram?.WebApp?.initData;if(!initData){alert("Откройте приложение через Telegram и повторите удаление.");return;}button.disabled=true;button.textContent="Удаляем…";try{const response=await fetch(REGISTRATION_API+"/api/customer/delete-profile",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({initData})});const result=await response.json().catch(()=>({}));if(!response.ok||!result.ok)throw new Error(result.error||"Не удалось удалить профиль с сервера.");const keys=["broasted_customer_profile_v1","broasted_avatar_v1","broasted_cart_v1","broasted_favorites_v1","broasted_order_history_v1","broasted_delivery_address_v1","broasted_saved_addresses_v1","broasted_account_history_ids_v1","broasted_account_history_orders_v1"];for(const key of keys){try{localStorage.removeItem(key+identitySuffix());}catch{}}if(result.kvCleanupComplete===false){alert("Профиль и записи заказов удалены из основной базы. Часть резервных записей KV не удалось проверить или очистить из-за временной ошибки хранилища. Заказы, ранее сохранённые в архиве Google Диска, остаются там. Не создавайте новый профиль до повторной проверки.");window.location.reload();return;}alert("Профиль и история заказов удалены из основной базы. Заказы, ранее сохранённые в отдельном архиве Google Диска, остаются там. Приложение перезапустится.");window.location.reload();}catch(error){alert(String(error?.message||"Не удалось удалить профиль. Попробуйте ещё раз."));button.disabled=false;button.textContent=original;}};
document.getElementById("saveAccount").onclick=()=>{const name=document.getElementById("accountName").value.trim();if(name.length<2){alert("Имя должно содержать не менее двух символов.");return;}const verifiedProfile=loadCustomerProfile();if(!verifiedProfile||!verifiedProfile.phone||verifiedProfile.phoneVerified!==true){alert("Не удалось проверить подтверждённый номер. Перезапустите приложение через Telegram.");return;}const profile={name,phone:verifiedProfile.phone,phoneVerified:true};try{localStorage.setItem(PROFILE_KEY,JSON.stringify(profile));const saved=JSON.parse(localStorage.getItem(PROFILE_KEY)||"null");if(!saved||saved.name!==name||saved.phone!==verifiedProfile.phone||saved.phoneVerified!==true)throw new Error("profile verification failed");}catch{alert("Не удалось сохранить изменения профиля на этом устройстве.");return;}applyCustomerProfile(profile);document.getElementById("registrationName").value=name;document.getElementById("registrationPhone").value=verifiedProfile.phone;renderAccountButton();document.getElementById("accountModal").classList.add("hidden");showToast("Профиль обновлён","Имя и номер телефона сохранены.");};

const products=[];
const PRODUCTS_KEY="broasted_products_v1";
const CATEGORIES_KEY="broasted_categories_v1";
let legacyProductCache=[];try{const cached=JSON.parse(localStorage.getItem(PRODUCTS_KEY)||"[]");if(Array.isArray(cached)){legacyProductCache=cached;products.push(...cached.filter(product=>product&&typeof product==="object"&&product.id!==undefined));}}catch{}
const QUICK_MENU_VIEWS=new Set(["Вы заказывали","Избранное"]);
 let productCategories=[];
try{const savedCategories=JSON.parse(localStorage.getItem(CATEGORIES_KEY)||"[]");if(Array.isArray(savedCategories))productCategories=savedCategories.filter(x=>typeof x==="string"&&x.trim()&&!QUICK_MENU_VIEWS.has(x.trim()));}catch{}
products.forEach(p=>{if(p.c&&!QUICK_MENU_VIEWS.has(String(p.c).trim())&&!productCategories.includes(p.c))productCategories.push(p.c);});
function saveCategories(){try{localStorage.setItem(CATEGORIES_KEY,JSON.stringify(productCategories));}catch{}persistSharedMenu();}
let sharedMenuLoaded=false,sharedMenuExists=false,menuSaveQueue=Promise.resolve(),sharedMenuRequestPromise=null;
const MENU_SNAPSHOT_KEY="broasted_shared_menu_cache_v1",MENU_REFRESH_INTERVAL=60*60*1000;
let menuImageVersion="1",menuFetchedAt=0,menuRefreshPromise=null;
function saveMenuSnapshot(){try{if(!sharedMenuExists)return;const cachedProducts=products.map(product=>({...product,image:typeof product.image==="string"&&product.image.startsWith("data:image/")?"":product.image}));localStorage.setItem(MENU_SNAPSHOT_KEY,JSON.stringify({products:cachedProducts,categories:productCategories,productStocks,stoppedProducts,workMode,imagesUpdatedAt:menuImageVersion,savedAt:menuFetchedAt}));}catch(error){console.warn("BROASTED menu cache could not be saved:",String(error?.name||"Error"));}}
function restoreMenuSnapshot(){try{const cached=JSON.parse(localStorage.getItem(MENU_SNAPSHOT_KEY)||"null");if(!cached||!Array.isArray(cached.products)||!cached.products.length)return false;products.splice(0,products.length,...cached.products.filter(product=>product&&product.id!==undefined));if(Array.isArray(cached.categories))productCategories.splice(0,productCategories.length,...cached.categories.filter(x=>typeof x==="string"&&x.trim()&&!QUICK_MENU_VIEWS.has(x.trim())));if(cached.productStocks&&typeof cached.productStocks==="object"&&!Array.isArray(cached.productStocks))productStocks={...cached.productStocks};if(cached.stoppedProducts&&typeof cached.stoppedProducts==="object"&&!Array.isArray(cached.stoppedProducts))stoppedProducts={...cached.stoppedProducts};if(["auto","open","closed"].includes(cached.workMode))workMode=cached.workMode;menuImageVersion=String(cached.imagesUpdatedAt||"1");menuFetchedAt=Number(cached.savedAt)||0;sharedMenuExists=true;try{localStorage.setItem(WORK_MODE_KEY,workMode);localStorage.setItem(STOCK_KEY,JSON.stringify(productStocks));localStorage.setItem(PRODUCTS_KEY,JSON.stringify(products));localStorage.setItem(CATEGORIES_KEY,JSON.stringify(productCategories));localStorage.setItem(STOP_KEY,JSON.stringify(stoppedProducts));}catch{}return true;}catch{return false;}}
function applySharedMenuData(result){if(!result||!Array.isArray(result.products))return false;if(["auto","open","closed"].includes(result.workMode)){workMode=result.workMode;try{localStorage.setItem(WORK_MODE_KEY,workMode);}catch{}}products.splice(0,products.length,...result.products.map(product=>{const legacy=legacyProductCache.find(item=>String(item.id)===String(product.id));return {...product,image:typeof product.image==="string"?(product.image.startsWith("http")||product.image.startsWith("data:")?product.image:REGISTRATION_API+product.image):(product.image===true?REGISTRATION_API+"/api/menu-image/"+String(product.id):""),...((product.w===undefined||product.w==="")&&legacy?.w!==undefined?{w:legacy.w,wu:legacy.wu||"г"}:{})};}));if(Array.isArray(result.categories))productCategories.splice(0,productCategories.length,...result.categories.filter(x=>typeof x==="string"&&x.trim()&&!QUICK_MENU_VIEWS.has(x.trim())));if(result.productStocks&&typeof result.productStocks==="object"&&!Array.isArray(result.productStocks))productStocks={...result.productStocks};if(result.stoppedProducts&&typeof result.stoppedProducts==="object"&&!Array.isArray(result.stoppedProducts))stoppedProducts={...result.stoppedProducts};menuImageVersion=String(result.imagesUpdatedAt||result.updatedAt||"1");menuFetchedAt=Date.now();sharedMenuExists=true;try{localStorage.setItem(STOCK_KEY,JSON.stringify(productStocks));localStorage.setItem(PRODUCTS_KEY,JSON.stringify(products));localStorage.setItem(CATEGORIES_KEY,JSON.stringify(productCategories));localStorage.setItem(STOP_KEY,JSON.stringify(stoppedProducts));}catch{}saveMenuSnapshot();return true;}
async function persistSharedMenu(){
 if(!sharedMenuLoaded||!currentAdminAccess?.allowed)return;
 const snapshotProducts=JSON.parse(JSON.stringify(products));
 const imageFailures=[],imageBackupFailures=[];
 for(const product of snapshotProducts){
  const id=String(product.id);
  if(typeof product.image==="string"&&product.image.startsWith("data:image/")){
   const data=product.image;
   if(!/^data:image\/(webp|jpeg);base64,/.test(data)){
    if(!await saveLocalMenuImage(id,data))imageBackupFailures.push(product.n||("Товар №"+id));
    menuImageData[id]=data;
    product.image="";
    const live=products.find(item=>String(item.id)===id);if(live)live.image="";
    imageFailures.push(live?.n||("Товар №"+id));
    continue;
   }
   try{
    const uploaded=await adminApi("/api/admin/optimize-menu-images",{images:{[id]:data}});
    if(Number(uploaded.optimized)>0){
     product.image="/api/menu-image/"+id;
     const live=products.find(item=>String(item.id)===id);if(live)live.image=product.image;
     menuImageData[id]=data;
     menuImageVersion=String(uploaded.updatedAt||menuImageVersion);
     await removeLocalMenuImage(id);
    }else throw new Error("Сервер не подтвердил сохранение фотографии");
   }catch(error){
    if(!await saveLocalMenuImage(id,data))imageBackupFailures.push(products.find(item=>String(item.id)===id)?.n||("Товар №"+id));
    menuImageData[id]=data;
    product.image="";
    const live=products.find(item=>String(item.id)===id);if(live)live.image="";
    imageFailures.push(products.find(item=>String(item.id)===id)?.n||("Товар №"+id));
    console.warn("BROASTED image upload failed:",id,String(error?.message||error));
   }
  }else if(typeof product.image==="string"&&product.image.includes("/api/menu-image/")){
   product.image="/api/menu-image/"+id;
  }else product.image="";
 }
 const snapshot={products:snapshotProducts,categories:[...productCategories],productStocks:{...productStocks}};
 menuSaveQueue=menuSaveQueue.catch(()=>{}).then(()=>adminApi("/api/admin/menu",snapshot));
 try{
  const result=await menuSaveQueue;
  if(result?.updatedAt){menuFetchedAt=Date.now();menuImageBundleLoaded=false;}
  saveMenuSnapshot();
  if(imageFailures.length)showToast("Меню сохранено, но не все фото загружены",(imageBackupFailures.length?"Не удалось создать локальную копию для: "+[...new Set(imageBackupFailures)].join(", ")+". Не закрывай эту страницу, пока не сохранишь исходники отдельно. ":"Исходники остались на этом устройстве. " )+"Подготовь их вручную в WebP: "+[...new Set(imageFailures)].join(", "));
 }catch(error){showToast("Не удалось сохранить меню",error.message||"Проверь подключение.");}
}
function saveProducts(){try{const cached=products.map(product=>({...product,image:typeof product.image==="string"&&product.image.startsWith("data:image/")?"":product.image}));localStorage.setItem(PRODUCTS_KEY,JSON.stringify(cached));}catch{}persistSharedMenu();}
async function fetchSharedMenuData(){if(!sharedMenuRequestPromise){sharedMenuRequestPromise=(async()=>{const response=await fetch(REGISTRATION_API+"/api/menu",{cache:"no-store"});const result=await response.json();if(!response.ok||!result.ok)throw new Error(result.error||"Не удалось загрузить меню.");return result;})();}try{return await sharedMenuRequestPromise;}finally{sharedMenuRequestPromise=null;}}
async function fetchMenuLiveData(){const response=await fetch(REGISTRATION_API+"/api/menu-live",{cache:"no-store"});const result=await response.json();if(!response.ok||!result.ok)throw new Error(result.error||"Не удалось обновить остатки.");return result;}
async function loadMenuImageBundle(version){try{const response=await fetch(REGISTRATION_API+"/api/menu-images?v="+encodeURIComponent(version||"1"),{cache:"force-cache"});const result=await response.json();return response.ok&&result.ok&&result.images&&typeof result.images==="object"?result.images:{};}catch(error){console.warn("BROASTED image bundle failed:",String(error?.name||"Error"));return {};}}
async function refreshSharedMenuFromServer(){if(menuRefreshPromise)return menuRefreshPromise;menuRefreshPromise=(async()=>{const result=await fetchSharedMenuData();if(applySharedMenuData(result)){menuImageData={};menuImageBundleLoaded=true;if(currentAdminAccess?.allowed)await restoreLocalMenuImages();sharedMenuLoaded=true;renderMenu();renderProductManager();renderCategoryManager();updateCart();updateWorkStatus();renderStockManager();}})().catch(error=>{console.warn("BROASTED menu refresh failed:",String(error?.message||error));}).finally(()=>{menuRefreshPromise=null;});return menuRefreshPromise;}
async function loadSharedMenu(force=false){try{if(sharedMenuExists){menuImageData=await loadMenuImageBundle(menuImageVersion);await restoreLocalMenuImages();menuImageBundleLoaded=true;renderMenu();}if(force||!menuFetchedAt||Date.now()-menuFetchedAt>=MENU_REFRESH_INTERVAL||!sharedMenuExists)await refreshSharedMenuFromServer();}catch(error){reportNetworkFailure(error);console.warn("BROASTED menu load failed:",String(error?.message||error));}sharedMenuLoaded=true;}
let lastMenuImageCompressionError="";
async function compressMenuImageData(data){
 try{
  if(typeof data!=="string"||!data.startsWith("data:image/")){lastMenuImageCompressionError="неверный формат исходника";return "";}
  const img=new Image();
  await new Promise((resolve,reject)=>{img.onload=resolve;img.onerror=()=>reject(new Error("браузер не открыл исходное фото"));img.src=data;});
  const scale=Math.min(1,720/Math.max(img.naturalWidth||img.width,img.naturalHeight||img.height));
  const canvas=document.createElement("canvas");
  canvas.width=Math.max(1,Math.round((img.naturalWidth||img.width)*scale));
  canvas.height=Math.max(1,Math.round((img.naturalHeight||img.height)*scale));
  const ctx=canvas.getContext("2d");
  if(!ctx)throw new Error("браузер не выделил canvas");
  ctx.drawImage(img,0,0,canvas.width,canvas.height);
  let result=canvas.toDataURL("image/webp",.80);
  if(!result.startsWith("data:image/webp;"))result=canvas.toDataURL("image/jpeg",.78);
  if(!/^data:image\/(webp|jpeg);base64,/.test(result))throw new Error("браузер не смог подготовить JPEG/WebP");
  if(result.length>700000){
   result=canvas.toDataURL(result.startsWith("data:image/webp;")?"image/webp":"image/jpeg",.62);
  }
  if(result.length>950000)throw new Error("фото слишком большое после сжатия");
  lastMenuImageCompressionError="";
  return result;
 }catch(error){lastMenuImageCompressionError=String(error?.message||error);console.warn("BROASTED image compression failed:",error);return "";}
}
let menuImageOptimizationPromise=null;
async function optimizeExistingMenuImages(){
 if(menuImageOptimizationPromise)return menuImageOptimizationPromise;
 if(!currentAdminAccess?.allowed||!Object.keys(menuImageData).length)return;
 menuImageOptimizationPromise=(async()=>{
  const entries=Object.entries(menuImageData).filter(([,data])=>typeof data==="string"&&data.startsWith("data:image/")&&!data.startsWith("data:image/webp;"));
  if(!entries.length)return;
  const failed=[],backupFailed=[],cleanupIds=[];
  let optimizedCount=0,cleanupFailed=false;
  for(const [id,data] of entries){
   const product=products.find(item=>String(item.id)===String(id));
   const name=product?.n||("Товар №"+id);
   const backedUp=await saveLocalMenuImage(id,data);
   if(!backedUp){failed.push(name);backupFailed.push(name);continue;}
   let uploadedWebp=false;
   try{
    const compressed=await compressMenuImageData(data);
    if(!compressed){failed.push(name+" — "+(lastMenuImageCompressionError||"неизвестная ошибка"));menuImageData[id]=data;continue;}
    const result=await adminApi("/api/admin/optimize-menu-images",{images:{[id]:compressed}});
    if(Number(result.optimized)>0){
     menuImageData[id]=compressed;
     if(product)product.image="/api/menu-image/"+id;
     optimizedCount++;
     uploadedWebp=true;
     if(result.updatedAt)menuImageVersion=String(result.updatedAt);
     await removeLocalMenuImage(id);
    }else{failed.push(name);menuImageData[id]=data;if(product)product.image="";}
   }catch(error){
    failed.push(name);menuImageData[id]=data;if(product)product.image="";
    console.warn("BROASTED image optimization failed for product",id,String(error?.message||error));
   }
   if(!uploadedWebp){menuImageData[id]=data;}
  }
  // Legacy originals are retained until a WebP replacement is confirmed.
  if(cleanupIds.length||optimizedCount){menuFetchedAt=Date.now();menuImageBundleLoaded=false;await persistSharedMenu();renderMenu();renderProductManager();saveMenuSnapshot();}
  if(failed.length)showToast("Часть фото не удалось перевести в WebP",(backupFailed.length?"Не удалось сохранить локальную копию: "+[...new Set(backupFailed)].join(", ")+". Эти фото не удалялись с сервера. ":"Оригиналы сохранены на этом устройстве. ")+(cleanupFailed?"Не удалось удалить старые копии с сервера; очистка повторится при следующей попытке. ":"")+"Подготовь вручную: "+[...new Set(failed)].join(", "));
  else if(optimizedCount)showToast("Фотографии обработаны",optimizedCount+" фото сжато и сохранено в подходящем формате.");
 })().catch(error=>{console.warn("BROASTED image optimization failed:",String(error?.message||error));showToast("Ошибка оптимизации фотографий","Оригиналы не отправлялись повторно. Попробуй позже.");}).finally(()=>{menuImageOptimizationPromise=null;});
 return menuImageOptimizationPromise;
}
async function loadSharedMenu(){try{const result=await fetchSharedMenuData();if(result){if(["auto","open","closed"].includes(result.workMode)){workMode=result.workMode;try{localStorage.setItem(WORK_MODE_KEY,workMode);}catch{}}if(Array.isArray(result.products)){sharedMenuExists=true;products.splice(0,products.length,...result.products.map(product=>{const legacy=legacyProductCache.find(item=>String(item.id)===String(product.id));return {...product,image:typeof product.image==="string"?(product.image.startsWith("http")||product.image.startsWith("data:")?product.image:REGISTRATION_API+product.image):(product.image===true?REGISTRATION_API+"/api/menu-image/"+String(product.id):""),...((product.w===undefined||product.w==="")&&legacy?.w!==undefined?{w:legacy.w,wu:legacy.wu||"г"}:{})};}));menuImageData={};menuImageBundleLoaded=true;if(currentAdminAccess?.allowed)await restoreLocalMenuImages();if(Array.isArray(result.categories))productCategories.splice(0,productCategories.length,...result.categories.filter(x=>typeof x==="string"&&x.trim()&&!QUICK_MENU_VIEWS.has(x.trim())));if(result.productStocks&&typeof result.productStocks==="object"&&!Array.isArray(result.productStocks))productStocks={...productStocks,...result.productStocks};if(result.stoppedProducts&&typeof result.stoppedProducts==="object")stoppedProducts=result.stoppedProducts;localStorage.setItem(STOCK_KEY,JSON.stringify(productStocks));localStorage.setItem(PRODUCTS_KEY,JSON.stringify(products));localStorage.setItem(CATEGORIES_KEY,JSON.stringify(productCategories));saveStopList();}}}catch(error){console.warn("BROASTED shared menu load failed:",String(error?.message||error));}sharedMenuLoaded=true;}
async function syncSharedStopList(){try{const result=await fetchMenuLiveData();let changed=false;if(result.stoppedProducts&&typeof result.stoppedProducts==="object"&&JSON.stringify(result.stoppedProducts)!==JSON.stringify(stoppedProducts)){stoppedProducts=result.stoppedProducts;saveStopList();changed=true;}if(result.productStocks&&typeof result.productStocks==="object"&&JSON.stringify(result.productStocks)!==JSON.stringify(productStocks)){productStocks={...result.productStocks};try{localStorage.setItem(STOCK_KEY,JSON.stringify(productStocks));}catch{}changed=true;}if(["auto","open","closed"].includes(result.workMode)&&result.workMode!==workMode){workMode=result.workMode;try{localStorage.setItem(WORK_MODE_KEY,workMode);}catch{}changed=true;updateWorkStatus();}if(changed){saveMenuSnapshot();renderMenu();}if(!document.getElementById("adminPanel").classList.contains("hidden"))renderStopManager();}catch(error){}}
const CART_KEY="broasted_cart_v1"+identitySuffix();
function loadCart(){try{const saved=JSON.parse(localStorage.getItem(CART_KEY)||"{}");if(!saved||typeof saved!=="object"||Array.isArray(saved))return {};const valid={};for(const [id,qty] of Object.entries(saved)){if(products.some(p=>String(p.id)===id)&&Number.isInteger(qty)&&qty>0)valid[id]=qty;}return valid;}catch{return {};}}
const FAVORITES_KEY="broasted_favorites_v1"+identitySuffix();
function loadFavorites(){try{const saved=JSON.parse(localStorage.getItem(FAVORITES_KEY)||"[]");return Array.isArray(saved)?saved.map(String).filter(id=>products.some(p=>String(p.id)===id)):[];}catch{return [];}}
let favorites=loadFavorites();
const ORDER_HISTORY_KEY="broasted_order_history_v1"+identitySuffix();
function loadOrderHistory(){try{const saved=JSON.parse(localStorage.getItem(ORDER_HISTORY_KEY)||"[]");return Array.isArray(saved)?saved.filter(x=>x&&x.id!==undefined&&Number.isFinite(Number(x.orders))&&Number(x.orders)>0).map(x=>({id:String(x.id),orders:Number(x.orders),units:Math.max(0,Number(x.units)||0),lastOrderedAt:Number(x.lastOrderedAt)||0})):[];}catch{return [];}}
let orderHistory=loadOrderHistory();
function saveOrderHistory(){try{localStorage.setItem(ORDER_HISTORY_KEY,JSON.stringify(orderHistory));}catch{showToast("История не сохранена","Проверьте память устройства.");}}
function recordOrderedItems(items){const now=Date.now();for(const item of items){let entry=orderHistory.find(x=>x.id===String(item.id));if(!entry){entry={id:String(item.id),orders:0,units:0,lastOrderedAt:0};orderHistory.push(entry);}entry.orders+=1;entry.units+=Number(item.qty)||0;entry.lastOrderedAt=now;}saveOrderHistory();}
function orderedProducts(){return orderHistory.slice().sort((a,b)=>b.orders-a.orders||b.lastOrderedAt-a.lastOrderedAt).map(entry=>({entry,product:products.find(p=>String(p.id)===entry.id)})).filter(x=>x.product);}
function saveFavorites(){try{localStorage.setItem(FAVORITES_KEY,JSON.stringify(favorites));}catch{showToast("Не удалось сохранить избранное","Проверьте память устройства.");}}
function toggleFavorite(id){
 id=String(id);
 const isFavorite=favorites.includes(id);
 favorites=isFavorite?favorites.filter(x=>x!==id):[...favorites,id];
 saveFavorites();
 // Keep the favorites counter in the quick link current without rebuilding product cards.
 const favoritesCount=document.querySelector('#menuQuickLinks [data-cat="Избранное"] .quick-link-count');
 if(favoritesCount)favoritesCount.textContent=String(favorites.length);
 // Rebuild the menu only when its contents must change.
 if(category==="Избранное")renderMenu();
 // Update the existing controls in place; do not recreate product cards or images.
 document.querySelectorAll("[data-fav-toggle]").forEach(button=>{
  if(String(button.dataset.favToggle)!==id)return;
  button.classList.toggle("active",!isFavorite);
  if(button.classList.contains("product-modal-favorite"))button.textContent=isFavorite?"Добавить в избранное":"Убрать из избранного";
 });
}
let cart=loadCart(),category="Все",mode="pickup";
function saveCart(){try{localStorage.setItem(CART_KEY,JSON.stringify(cart));}catch{showToast("Корзина не сохранена","Недостаточно места в памяти устройства.");}}
const WORK_MODE_KEY="broasted_work_mode_v1";
let workMode="auto";try{workMode=localStorage.getItem(WORK_MODE_KEY)||"auto";}catch{}
const MOSCOW_TZ="Europe/Moscow";
function moscowClock(){const parts=new Intl.DateTimeFormat("en-GB",{timeZone:MOSCOW_TZ,hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(new Date());return Number(parts.find(x=>x.type==="hour").value)*60+Number(parts.find(x=>x.type==="minute").value);}
 let pickupTimeMode="ASAP";
function renderPickupTimeOptions(){document.querySelectorAll("[data-pickup-mode]").forEach(button=>button.classList.toggle("selected",button.dataset.pickupMode===pickupTimeMode));document.getElementById("pickupTimeWrap")?.classList.toggle("hidden",pickupTimeMode!=="scheduled");}
document.querySelectorAll("[data-pickup-mode]").forEach(button=>button.addEventListener("click",()=>{pickupTimeMode=button.dataset.pickupMode;renderPickupTimeOptions();}));
function getRequestedPickupTime(){if(pickupTimeMode==="ASAP")return "ASAP";const input=document.getElementById("pickupTime"),value=String(input?.value||"").trim();if(!value)throw new Error("Укажите время, к которому вы придёте.");const match=/^(\d{2}):(\d{2})$/.exec(value);if(!match)throw new Error("Укажите время в формате ЧЧ:ММ.");const hour=Number(match[1]),minute=Number(match[2]),requested=hour*60+minute;if(hour>23||minute>59||requested>1350)throw new Error("Последнее время приготовления — 22:30.");const parts=new Intl.DateTimeFormat("en-GB",{timeZone:MOSCOW_TZ,hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(new Date());const now=Number(parts.find(x=>x.type==="hour").value)*60+Number(parts.find(x=>x.type==="minute").value)+Number(parts.find(x=>x.type==="second").value)/60;if(requested<now+10)throw new Error("Выберите время минимум через 10 минут от текущего.");return value;}

function isRestaurantOpen(){if(workMode==="open")return true;if(workMode==="closed")return false;const t=moscowClock();return t>=690&&t<1350;}
let workStatusBoundaryTimer=null;
function scheduleWorkStatusBoundary(){
 if(workStatusBoundaryTimer){clearTimeout(workStatusBoundaryTimer);workStatusBoundaryTimer=null;}
 if(workMode!=="auto")return;
 const parts=new Intl.DateTimeFormat("en-GB",{timeZone:MOSCOW_TZ,hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(new Date());
 const hour=Number(parts.find(x=>x.type==="hour").value),minute=Number(parts.find(x=>x.type==="minute").value),second=Number(parts.find(x=>x.type==="second").value);
 const nowSeconds=hour*3600+minute*60+second;
 const openSeconds=11*3600+30*60,closeSeconds=22*3600+30*60;
 const nextBoundary=nowSeconds<openSeconds?openSeconds:nowSeconds<closeSeconds?closeSeconds:24*3600+openSeconds;
 workStatusBoundaryTimer=setTimeout(()=>{workStatusBoundaryTimer=null;updateWorkStatus();},Math.max(250,nextBoundary-nowSeconds)*1000+150);
}
function animateWorkStatusChange(element,open){
 if(!document.getElementById("broastedWorkStatusAnimation")){
  const style=document.createElement("style");
  style.id="broastedWorkStatusAnimation";
  style.textContent="@keyframes broastedWorkStatusChange{0%{opacity:.55;transform:translateY(3px) scale(.985);filter:brightness(.9)}55%{opacity:1;transform:translateY(-1px) scale(1.015);filter:brightness(1.12)}100%{opacity:1;transform:translateY(0) scale(1);filter:brightness(1)}}.work-status.status-changing{animation:broastedWorkStatusChange .72s cubic-bezier(.2,.75,.25,1)}@media(prefers-reduced-motion:reduce){.work-status.status-changing{animation:none}}";
  document.head.appendChild(style);
 }
 element.classList.remove("status-changing");
 void element.offsetWidth;
 element.classList.add("status-changing");
 element.dataset.openState=open?"open":"closed";
}
function updateWorkStatus(){
 const open=isRestaurantOpen(),el=document.getElementById("workStatus");
 if(el){
  const nextState=open?"open":"closed",previousState=el.dataset.openState;
  el.className="work-status "+(open?"open":"closed");
  el.textContent=open?"Открыто · принимаем заказы до 22:30":"Закрыто · откроемся в 11:30";
  if(previousState&&previousState!==nextState)animateWorkStatusChange(el,open);
  else el.dataset.openState=nextState;
 }
 const modeLabel=document.getElementById("adminWorkMode");
 if(modeLabel)modeLabel.textContent=workMode==="auto"?"По расписанию":workMode==="open"?"Открыто вручную":"Закрыто вручную";
 document.querySelectorAll("[data-work-mode]").forEach(b=>b.classList.toggle("selected",b.dataset.workMode===workMode));
 const orderButton=document.getElementById("placeOrder");
 if(orderButton){orderButton.disabled=orderSubmissionInProgress||!open;orderButton.textContent=open?"Подтвердить заказ":"Приём заказов закрыт";orderButton.style.opacity=open?"1":".65";}
 scheduleWorkStatusBoundary();
}
const money=n=>n.toLocaleString("ru-RU")+" ₽";
function renderCats(){const quick=document.getElementById("menuQuickLinks");if(quick){const links=[["Вы заказывали","↻",orderedProducts().length],["Избранное","♥",favorites.length]];quick.innerHTML=links.map(([name,icon,count])=>'<button type="button" class="quick-link '+(category===name?"active":"")+'" data-cat="'+name+'"><span class="quick-link-icon">'+icon+'</span><span>'+name+'</span><span class="quick-link-count">'+count+'</span></button>').join("");}let cats=["Все",...productCategories.filter(c=>!QUICK_MENU_VIEWS.has(c))];categories.innerHTML=cats.map(c=>'<button class="chip '+(c===category?'active':'')+'" data-cat="'+safeText(c)+'">'+safeText(c)+'</button>').join("");}
function renderCategorySelect(){const select=document.getElementById("newProductCategory");if(!select)return;const current=select.value;select.innerHTML='<option value="">— Сначала выбери категорию —</option>'+productCategories.filter(c=>!QUICK_MENU_VIEWS.has(c)).map(c=>'<option value="'+safeText(c)+'">'+safeText(c)+'</option>').join("");if(productCategories.includes(current))select.value=current;else select.value="";select.disabled=!productCategories.length;const button=document.getElementById("addProduct");button.disabled=!productCategories.length||!select.value;button.style.opacity=button.disabled?".5":"1";}function renderCategoryManager(){const target=document.getElementById("categoryManager");if(!target)return;target.innerHTML=productCategories.filter(cat=>!QUICK_MENU_VIEWS.has(cat)).map(cat=>'<div class="product-admin-row"><span>'+safeText(cat)+' <small class="muted">· '+products.filter(p=>p.c===cat).length+' товаров</small></span><div style="display:flex;gap:6px;flex-wrap:wrap"><button data-edit-category="'+safeText(cat)+'">Изменить</button><button data-remove-category="'+safeText(cat)+'">Удалить</button></div></div>').join("")||'<p class="muted">Категорий пока нет.</p>';renderCategorySelect();}
function parseKbju(value){
 const raw=String(value||"");
 const number="[0-9]+(?:[.,][0-9]+)?";
 const find=re=>{const m=raw.match(re);return m?(m[1]||m[2]||""):"";};
 const calories=find(new RegExp("(?:К\\s*[:：]?\\s*("+number+")\\s*ккал|("+number+")\\s*ккал)","i"));
 const protein=find(new RegExp("(?:^|[·|,;\\s])(?:Б|Белки)\\s*[:：]?\\s*("+number+"|—)","i"));
 const fat=find(new RegExp("(?:^|[·|,;\\s])(?:Ж|Г|Жиры)\\s*[:：]?\\s*("+number+"|—)","i"));
 const carbs=find(new RegExp("(?:^|[·|,;\\s])(?:У|Углеводы)\\s*[:：]?\\s*("+number+"|—)","i"));
 const nums=raw.match(/[0-9]+(?:[.,][0-9]+)?/g)||[];
 const hasLabels=/(?:К|ккал|Б|Белки|Ж|Г|Жиры|У|Углеводы)\\s*[:：]?\\s*[0-9]/i.test(raw);
 return {
  calories:calories||(!hasLabels?nums[3]:"")||"",
  protein:protein||(!hasLabels?nums[0]:"")||"",
  fat:fat||(!hasLabels?nums[1]:"")||"",
  carbs:carbs||(!hasLabels?nums[2]:"")||""
 };
}
function formatKbju(value){
 if(!value)return "К — ккал · Б — г · Ж — г · У — г";
 const v=parseKbju(value);
 return "К "+(v.calories||"—")+" ккал · Б "+(v.protein||"—")+" г · Ж "+(v.fat||"—")+" г · У "+(v.carbs||"—")+" г";
}
function renderKbju(value){
 const v=parseKbju(value);
 const items=[["К",v.calories||"—","ккал"],["Б",v.protein||"—","г"],["Ж",v.fat||"—","г"],["У",v.carbs||"—","г"]];
 return '<div class="kbju-grid">'+items.map(([label,amount,unit])=>'<div class="kbju-item"><b>'+label+'</b><span>'+safeText(amount)+' <small>'+unit+'</small></span></div>').join("")+'</div>';
}
let menuImageData={},menuImageBundleLoaded=false;
const LOCAL_MENU_IMAGE_DB="broasted-local-menu-images-v1";
function openLocalMenuImageDb(){return new Promise((resolve,reject)=>{if(!("indexedDB"in window)){reject(new Error("Локальное хранилище недоступно"));return;}const request=indexedDB.open(LOCAL_MENU_IMAGE_DB,1);request.onupgradeneeded=()=>{const db=request.result;if(!db.objectStoreNames.contains("images"))db.createObjectStore("images");};request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error||new Error("Не удалось открыть локальное хранилище"));});}
async function saveLocalMenuImage(id,data){try{const db=await openLocalMenuImageDb();await new Promise((resolve,reject)=>{const tx=db.transaction("images","readwrite");tx.objectStore("images").put({data:String(data),savedAt:Date.now()},String(id));tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});db.close();return true;}catch(error){console.warn("BROASTED local image backup failed:",String(error?.message||error));return false;}}
async function loadLocalMenuImage(id){try{const db=await openLocalMenuImageDb();const value=await new Promise((resolve,reject)=>{const tx=db.transaction("images","readonly");const req=tx.objectStore("images").get(String(id));req.onsuccess=()=>resolve(req.result?.data||"");req.onerror=()=>reject(req.error);});db.close();return value;}catch{return "";}}
async function removeLocalMenuImage(id){try{const db=await openLocalMenuImageDb();await new Promise((resolve,reject)=>{const tx=db.transaction("images","readwrite");tx.objectStore("images").delete(String(id));tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});db.close();}catch{}}
async function restoreLocalMenuImages(){for(const product of products){const id=String(product.id);if(!menuImageData[id]){const local=await loadLocalMenuImage(id);if(local)menuImageData[id]=local;}}}
async function uploadLocalMenuImages(){
 if(!currentAdminAccess?.allowed)return;
 let uploadedCount=0,failed=[];
 for(const product of products){
  const id=String(product.id),original=await loadLocalMenuImage(id);
  if(!original||!original.startsWith("data:image/"))continue;
  menuImageData[id]=original;
  const compressed=await compressMenuImageData(original);
  if(!compressed){failed.push(product.n||("Товар №"+id));continue;}
  try{
   const result=await adminApi("/api/admin/optimize-menu-images",{images:{[id]:compressed}});
   if(Number(result.optimized)>0){
    product.image="/api/menu-image/"+id;
    menuImageData[id]=compressed;
    if(result.updatedAt)menuImageVersion=String(result.updatedAt);
    await removeLocalMenuImage(id);
    uploadedCount++;
   }else failed.push(product.n||("Товар №"+id));
  }catch(error){failed.push(product.n||("Товар №"+id));console.warn("BROASTED local image upload failed:",id,String(error?.message||error));}
 }
 if(uploadedCount){saveProducts();renderMenu();renderProductManager();}
 if(failed.length)showToast("Не все фотографии загружены","Не удалось загрузить: "+failed.join(", ")+". Исходники оставлены на устройстве.");
 else if(uploadedCount)showToast("Фотографии восстановлены",uploadedCount+" фото загружено в общее хранилище.");
}
function productImageSource(x){const source=typeof x.image==="string"?x.image:"";const absolute=source.startsWith("https://")||source.startsWith("http://")?source:source.startsWith("/api/menu-image/")?REGISTRATION_API+source:"";if(absolute){const path=absolute.split("?")[0];if(/\/api\/menu-image\/\d+$/.test(path))return path+"?v="+encodeURIComponent(menuImageVersion||"1");return absolute;}if(source.startsWith("data:image/"))return source;const bundled=menuImageData[String(x.id)];if(bundled)return bundled;return "";}
function productDetails(x){return {composition:x.composition||"Состав не указан.",kbju:formatKbju(x.kbju)};}
function renderProductCard(x){const stock=getStock(x.id),stopped=isProductStopped(x.id),out=stock!==null&&stock===0,history=orderHistory.find(h=>h.id===String(x.id)),qty=Number(cart[String(x.id)]||0),addLocked=stopped||out||!canAddProduct(x.id)||!isRestaurantOpen();return '<article class="item '+(stopped||out?"stopped":"")+'" data-product="'+x.id+'"><div class="food">'+(productImageSource(x)?'<img src="'+productImageSource(x)+'" alt="'+safeText(x.n)+'" loading="lazy" decoding="async" style="width:100%;height:100%;object-fit:cover">':'<div class="image-placeholder" aria-label="Фото не загружено"></div>')+(qty?'<span class="in-cart-badge" aria-label="В корзине '+qty+'">'+qty+'</span>':'')+'</div><div class="info"><div class="name">'+safeText(x.n)+'</div><div class="desc">'+safeText(x.d)+'</div>'+(x.w?'<div class="muted">Количество: '+safeText(x.w)+' '+safeText(x.wu||"г")+'</div>':'')+(category==="Вы заказывали"&&history?'<div class="card-meta muted">Заказывали: '+history.orders+' '+(history.orders===1?"раз":history.orders<5?"раза":"раз")+' · '+history.units+' шт.</div>':'<div class="card-meta muted">Нажмите, чтобы посмотреть состав и КБЖУ</div>')+(stopped?'<div class="stock-label">Временно в стоп-листе</div>':(out?'<div class="stock-label">Нет в наличии</div>':(stock!==null?'<div class="stock-label">'+stockLabel(x.id)+'</div>':(!isRestaurantOpen()?'<div class="stock-label">Приём заказов с 11:30 до 22:30</div>':""))))+'<div class="buy"><span class="price">'+money(x.p)+'</span><button class="favorite-btn '+(favorites.includes(String(x.id))?"active":"")+'" data-fav-toggle="'+x.id+'" aria-label="Избранное">&#9734;</button>'+(qty?'<div class="qty-stepper"><button type="button" data-dec="'+x.id+'" aria-label="Уменьшить количество">−</button><span class="qty-count">'+qty+'</span><button type="button" data-add="'+x.id+'" aria-label="Увеличить количество" '+(addLocked?"disabled":"")+'>+</button></div>':'<button class="add" data-add="'+x.id+'" '+(addLocked?"disabled":"")+'>'+(stopped||out?"Нет в наличии":(!isRestaurantOpen()?"Закрыто":(!canAddProduct(x.id)?"Лимит в корзине":"＋")))+'</button>')+'</div></div></article>';}
let lastPreparedCategory="";function prepareCategoryImages(section,priority="low"){if(!section)return;section.querySelectorAll(".food img").forEach(img=>{if(img.loading!=="eager")img.loading="eager";if("fetchPriority" in img)img.fetchPriority=priority;});}function prepareNearbyCategoryImages(section){if(!section)return;const sections=[...document.querySelectorAll("[data-menu-section]")],index=sections.indexOf(section);prepareCategoryImages(section,"high");const next=sections[index+1];if(next)prepareCategoryImages(next,"low");}function updateActiveCategory(){if(category!=="Все")return;const bar=document.getElementById("categories"),header=document.querySelector("header");if(!bar)return;const offset=(header?.getBoundingClientRect().height||0)+(bar.getBoundingClientRect().height||0)+24;let active="";const sections=[...document.querySelectorAll("[data-menu-section]")];sections.forEach(section=>{if(section.getBoundingClientRect().top<=offset)active=section.dataset.menuSection;});if(!active)active=sections[0]?.dataset.menuSection||"";if(active){const activeSection=sections.find(section=>section.dataset.menuSection===active);if(active!==lastPreparedCategory){lastPreparedCategory=active;prepareNearbyCategoryImages(activeSection);}bar.querySelectorAll("[data-cat]").forEach(button=>{const selected=button.dataset.cat===active;button.classList.toggle("active",selected);if(selected){const left=button.offsetLeft,right=left+button.offsetWidth;if(left<bar.scrollLeft)bar.scrollLeft=left;else if(right>bar.scrollLeft+bar.clientWidth)bar.scrollLeft=right-bar.clientWidth;}});}}
// Telegram MTProto connections can intermittently delay image requests.
// Retry twice with backoff, reusing the exact same URL so retries keep the
// existing Cloudflare edge-cache key and do not trigger extra D1 reads on cache misses.
document.addEventListener("error",event=>{
 const img=event.target;
 if(!(img instanceof HTMLImageElement)||!img.closest(".food"))return;
 const retries=Number(img.dataset.menuImageRetries||0);
 if(retries>=2){
  const placeholder=document.createElement("div");
  placeholder.className="image-placeholder";
  placeholder.setAttribute("aria-label","Фото временно недоступно");
  img.replaceWith(placeholder);
  return;
 }
 const source=img.currentSrc||img.src;
 const nextRetry=retries+1;
 img.dataset.menuImageRetries=String(nextRetry);
 const delay=nextRetry===1?700:1600;
 setTimeout(()=>{
  if(!img.isConnected)return;
  img.src=source;
 },delay);
},true);
function updateHeroFoodImage(){
 const image=document.getElementById("heroFoodImage");
 const visual=document.getElementById("heroFoodVisual");
 if(!image||!visual)return;
 const featured=products.find(p=>/кур|брост|крыл|ножк/i.test(String(p.n||"")+" "+String(p.c||""))&&productImageSource(p))
  ||products.find(p=>productImageSource(p));
 const source=featured?productImageSource(featured):"";
 if(!source){
  visual.classList.remove("has-image");
  image.removeAttribute("src");
  delete image.dataset.source;
  return;
 }
 if(image.dataset.source!==source){
  image.dataset.source=source;
  image.onload=()=>visual.classList.add("has-image");
  image.onerror=()=>visual.classList.remove("has-image");
  image.src=source;
 }else if(image.complete&&image.naturalWidth){
  visual.classList.add("has-image");
 }
}
function renderMenu(){updateHeroFoodImage();renderCats();let list=category==="Избранное"?products.filter(x=>favorites.includes(String(x.id))):category==="Вы заказывали"?orderedProducts().map(x=>x.product):products.filter(x=>category==="Все"||x.c===category);list=list.filter(x=>!isIndefinitelyStopped(x.id));if(category==="Все"){const groups=productCategories.filter(cat=>!QUICK_MENU_VIEWS.has(cat)).map(cat=>({cat,items:list.filter(x=>x.c===cat)})).filter(group=>group.items.length);menu.innerHTML=groups.map(group=>'<section class="menu-category" data-menu-section="'+safeText(group.cat)+'"><h2 class="menu-category-title">'+safeText(group.cat)+'</h2><div class="grid menu-category-grid">'+group.items.map(renderProductCard).join("")+'</div></section>').join("")||'<div class="muted" style="padding:18px">В меню пока нет доступных блюд.</div>';updateActiveCategory();}else{menu.innerHTML=list.map(renderProductCard).join("")||(category==="Вы заказывали"?'<div class="muted" style="padding:18px">Вы пока ничего не заказывали. Здесь появятся ваши блюда после первого заказа.</div>':category==="Избранное"?'<div class="muted" style="padding:18px">Здесь пока пусто. Добавьте понравившиеся блюда в избранное </div>':'<div class="muted" style="padding:18px">В этой категории пока нет блюд.</div>');}}


function updateCart(){saveCart();let entries=Object.entries(cart).filter(([id,q])=>q>0);let qty=entries.reduce((s,[id,q])=>s+q,0),total=entries.reduce((s,[id,q])=>{const product=products.find(x=>String(x.id)===String(id));return s+(Number(product?.p)||0)*q;},0);count.textContent=qty;sum.textContent=money(total)+" →";document.getElementById("total").textContent=money(total);cartLines.innerHTML=entries.length?entries.map(([id,q])=>{let x=products.find(p=>String(p.id)===String(id)),stock=getStock(id),atLimit=stock!==null&&q>=stock;if(!x)return "";return '<div class="cart-item"><div class="cart-item-info">'+safeText(x.n)+'<br><small class="muted">'+money(x.p)+(stock!==null?' · Остаток: '+stock+' шт.':'')+'</small></div><div class="cart-item-controls"><button class="chip" data-dec="'+id+'" aria-label="Уменьшить количество">−</button><span class="cart-item-qty">'+q+'</span><button class="chip" data-inc="'+id+'" aria-label="Увеличить количество" '+(atLimit?'disabled':'')+'>+</button></div><b class="cart-item-price">'+money(x.p*q)+'</b></div>'}).join(""):'Корзина пока пуста';document.getElementById("clearCart").style.display=entries.length?"block":"none";renderActiveOrderBar();}
function openProductModal(id){const x=products.find(p=>String(p.id)===String(id));if(!x)return;const d=productDetails(x),stopped=isProductStopped(x.id),stock=getStock(x.id),out=stock!==null&&stock===0,fav=favorites.includes(String(x.id)),description=String(x.d||"");document.getElementById("productModalContent").innerHTML=(productImageSource(x)?'<div class="product-modal-photo"><img src="'+productImageSource(x)+'" alt="'+safeText(x.n)+'" style="display:block;width:100%;max-height:300px;object-fit:contain;border-radius:14px;background:#111"></div>':'<div class="image-placeholder product-modal-placeholder">Фото не загружено</div>')+'<div class="product-modal-title">'+safeText(x.n)+'</div>'+'<div class="product-description-preview" id="productDescriptionText">'+safeText(description)+'</div>'+(description.length>110?'<button type="button" class="product-description-toggle" id="productDescriptionToggle">Читать далее</button>':'')+'<div class="product-modal-section"><b>Состав</b>'+safeText(d.composition)+'</div><div class="product-modal-section"><b>КБЖУ на 100 г</b><div class="product-modal-kbju">'+renderKbju(d.kbju)+'</div><small class="muted">Показатели указаны на карточке товара</small></div><div class="product-modal-section"><b>Цена</b>'+money(x.p)+'</div>'+(stock!==null?'<div class="product-modal-section"><b>Наличие</b>'+stockLabel(x.id)+'</div>':'')+'<button class="product-modal-favorite '+(fav?'active':'')+'" data-fav-toggle="'+x.id+'">'+(fav?'Убрать из избранного':'Добавить в избранное')+'</button><div class="product-modal-qty" style="display:flex;align-items:center;justify-content:flex-end;gap:12px;margin-top:16px"><button type="button" class="chip" data-dec="'+x.id+'" aria-label="Уменьшить количество">−</button><b class="product-modal-qty-count">'+Number(cart[String(x.id)]||0)+'</b><button type="button" class="chip" data-modal-add="'+x.id+'" aria-label="Увеличить количество" '+(stopped||out||!canAddProduct(x.id)||!isRestaurantOpen()?'disabled':'')+'>+</button></div>';const descriptionToggle=document.getElementById("productDescriptionToggle");if(descriptionToggle)descriptionToggle.onclick=()=>{const text=document.getElementById("productDescriptionText"),expanded=text.classList.toggle("expanded");descriptionToggle.textContent=expanded?"Свернуть":"Читать далее";};document.getElementById("productModal").classList.remove("hidden");}

document.getElementById("closeProductModal").onclick=()=>document.getElementById("productModal").classList.add("hidden");
document.getElementById("productModal").addEventListener("click",e=>{if(e.target.id==="productModal")document.getElementById("productModal").classList.add("hidden");});
document.getElementById("clearCart").onclick=()=>{if(!Object.values(cart).some(q=>q>0))return;cart={};updateCart();showToast("Корзина очищена","Все товары удалены.");};
document.addEventListener("click",e=>{let fav=e.target.closest("[data-fav-toggle]");if(fav){e.preventDefault();e.stopPropagation();toggleFavorite(fav.dataset.favToggle);return;}let dec=e.target.closest("[data-dec]");if(dec){e.preventDefault();e.stopPropagation();let id=String(dec.dataset.dec);cart[id]=Math.max(0,(cart[id]||0)-1);if(!cart[id])delete cart[id];updateCart();updateProductQuantityUI(id);return;}let c=e.target.closest("[data-cat]");if(c){const chosen=c.dataset.cat;if(chosen==="Все"){if(category!=="Все"){category="Все";renderMenu();}requestAnimationFrame(()=>requestAnimationFrame(()=>{const firstSection=document.querySelector("#menu [data-menu-section]");if(firstSection){lastPreparedCategory=firstSection.dataset.menuSection||"";prepareNearbyCategoryImages(firstSection);firstSection.scrollIntoView({behavior:"smooth",block:"start"});}else{document.getElementById("heading")?.scrollIntoView({behavior:"smooth",block:"start"});}}));}else if(productCategories.includes(chosen)){category="Все";renderMenu();const section=[...document.querySelectorAll("[data-menu-section]")].find(node=>node.dataset.menuSection===chosen);if(section){lastPreparedCategory=chosen;prepareNearbyCategoryImages(section);const header=document.querySelector("header"),bar=document.getElementById("categories"),offset=(header?.getBoundingClientRect().height||0)+(bar?.getBoundingClientRect().height||0)+12;window.scrollTo({top:window.scrollY+section.getBoundingClientRect().top-offset,behavior:"smooth"});}}else{category=chosen;renderMenu();if(category!=="Все")document.getElementById("heading")?.scrollIntoView({behavior:"smooth",block:"start"});}}let a=e.target.closest("[data-add]");if(a){e.preventDefault();e.stopPropagation();if(!isRestaurantOpen()){showToast("Ресторан закрыт","Приём заказов — ежедневно с 11:30 до 22:30.");return;}if(tryAddToCart(a.dataset.add,false))updateProductQuantityUI(a.dataset.add);return;}let inc=e.target.closest("[data-inc]");if(inc){e.preventDefault();e.stopPropagation();if(!isRestaurantOpen()){showToast("Ресторан закрыт","Приём заказов — ежедневно с 11:30 до 22:30.");return;}if(tryAddToCart(inc.dataset.inc,false))updateProductQuantityUI(inc.dataset.inc);return;}let modalAdd=e.target.closest("[data-modal-add]");if(modalAdd){e.preventDefault();e.stopPropagation();const id=modalAdd.dataset.modalAdd;if(!isRestaurantOpen()){showToast("Ресторан закрыт","Приём заказов — ежедневно с 11:30 до 22:30.");return;}if(tryAddToCart(id,false))updateProductQuantityUI(id);return;}let product=e.target.closest("[data-product]");if(product){openProductModal(product.dataset.product);return;}});
openCart.onclick=()=>{const active=getVisibleActiveOrder();if(active&&!Object.values(cart).some(q=>q>0)){const panel=document.getElementById("activeOrderPanel");const opening=panel.classList.contains("hidden");panel.classList.toggle("hidden",!opening);checkout.classList.add("hidden");if(opening){if(isTerminalOrderStatus(active.status)){dismissOrderNotice(active.id);renderActiveOrderBar();}renderActiveOrderPanel(active);requestAnimationFrame(()=>panel.scrollIntoView({behavior:"smooth",block:"start"}));}return;}const opening=checkout.classList.contains("hidden");checkout.classList.toggle("hidden",!opening);document.getElementById("activeOrderPanel").classList.add("hidden");if(opening){renderPickupTimeOptions();requestAnimationFrame(()=>checkout.scrollIntoView({behavior:"smooth",block:"start"}));}};
const cartChicken=document.querySelector(".cart-chicken"),cartTracks=document.querySelector(".cart-tracks");
if(cartChicken&&cartTracks){
 let chickenEscapeLock=false;
 const scareChicken=()=>{
  if(chickenEscapeLock||Number.parseFloat(getComputedStyle(cartChicken).opacity)<.15)return;
  chickenEscapeLock=true;
  const chickenStyle=getComputedStyle(cartChicken);
  const startLeft=Number.parseFloat(chickenStyle.left)||10;
  const buttonWidth=cartChicken.parentElement?.clientWidth||300;
  const targetLeft=-cartChicken.offsetWidth-12;
  const walkingSpeed=Math.max(1,(buttonWidth-62)/28.5);
  const escapeDuration=Math.max(1.5,((startLeft-targetLeft)/(walkingSpeed*6))/0.92);
  cartChicken.style.setProperty("--escape-start-left",startLeft+"px");
  cartChicken.style.setProperty("--escape-duration",escapeDuration+"s");
  cartTracks.style.setProperty("--escape-duration",escapeDuration+"s");
  cartChicken.classList.remove("run-away");cartTracks.classList.remove("fade-after-scared");
  void cartChicken.offsetWidth;
  cartChicken.classList.add("run-away");cartTracks.classList.add("fade-after-scared");
  window.setTimeout(()=>{
   cartChicken.style.animation="none";cartTracks.style.animation="none";
   cartChicken.classList.remove("run-away");cartTracks.classList.remove("fade-after-scared");
   void cartChicken.offsetWidth;
   cartChicken.style.animation="";cartTracks.style.animation="";
   cartChicken.style.removeProperty("--escape-start-left");
   cartChicken.style.removeProperty("--escape-duration");
   cartTracks.style.removeProperty("--escape-duration");
   chickenEscapeLock=false;
  },escapeDuration*1000+180);
 };
 cartChicken.style.pointerEvents="auto";
 cartChicken.style.cursor="pointer";
 cartChicken.setAttribute("role","button");
 cartChicken.setAttribute("tabindex","0");
 cartChicken.setAttribute("aria-label","Нажать, чтобы курица убежала");
 cartChicken.addEventListener("click",event=>{if(Number.parseFloat(getComputedStyle(cartChicken).opacity)<.15)return;event.preventDefault();event.stopPropagation();scareChicken();});
 cartChicken.addEventListener("keydown",event=>{if((event.key==="Enter"||event.key===" ")&&Number.parseFloat(getComputedStyle(cartChicken).opacity)>=.15){event.preventDefault();event.stopPropagation();scareChicken();}});
}
document.querySelectorAll("[data-mode]").forEach(b=>b.onclick=()=>{mode=b.dataset.mode;document.querySelectorAll("[data-mode]").forEach(x=>x.classList.toggle("selected",x===b));addressWrap.classList.toggle("hidden",mode!=="delivery");if(mode==="delivery"&&namedAddresses.length===1)applyNamedAddress(0);saveCheckoutDraft();});
const streetInput=document.getElementById("streetInput"),houseInput=document.getElementById("houseInput"),corpusInput=document.getElementById("corpusInput"),structureInput=document.getElementById("structureInput");
const entranceInput=document.getElementById("entranceInput"),floorInput=document.getElementById("floorInput"),apartmentInput=document.getElementById("apartmentInput"),deliveryCommentInput=document.getElementById("deliveryCommentInput");
let selectedStreet="",selectedHouse="",selectedHouseId="",selectedDeliveryProof="",addressMode="map",selectedDeliveryPoint=null,deliveryMap=null,deliveryZoneLayer=null,deliveryZones=[];
const DELIVERY_ADDRESS_KEY="broasted_delivery_address_v2"+identitySuffix();
const addressFieldIds=["streetInput","houseInput","corpusInput","structureInput","entranceInput","floorInput","apartmentInput","deliveryCommentInput"];
function saveDeliveryAddress(){try{const values={};addressFieldIds.forEach(id=>{const el=document.getElementById(id);if(el)values[id]=el.value;});values.selectedStreet=selectedStreet;values.selectedStreetId=selectedStreetId;values.selectedHouseId=selectedHouseId;values.addressMode=addressMode;values.deliveryPoint=selectedDeliveryPoint;localStorage.setItem(DELIVERY_ADDRESS_KEY,JSON.stringify(values));}catch{}if(typeof saveCheckoutDraft==="function")saveCheckoutDraft();}
function restoreDeliveryAddress(){try{const saved=JSON.parse(localStorage.getItem(DELIVERY_ADDRESS_KEY)||"null");if(!saved||typeof saved!=="object")return;addressFieldIds.forEach(id=>{const el=document.getElementById(id);if(el&&typeof saved[id]==="string")el.value=saved[id];});selectedStreet=typeof saved.selectedStreet==="string"?saved.selectedStreet:streetInput.value.trim();selectedStreetId=typeof saved.selectedStreetId==="string"?saved.selectedStreetId:"";selectedHouse=houseInput.value.trim();selectedHouseId=typeof saved.selectedHouseId==="string"?saved.selectedHouseId:"";addressMode=saved.addressMode==="manual"?"manual":"map";selectedDeliveryPoint=saved.addressMode!=="manual"&&saved.deliveryPoint&&Number.isFinite(Number(saved.deliveryPoint.lat))&&Number.isFinite(Number(saved.deliveryPoint.lon))?{lat:Number(saved.deliveryPoint.lat),lon:Number(saved.deliveryPoint.lon)}:null;}catch{}}
let selectedStreetId="";
restoreDeliveryAddress();
const streetSuggestions=document.createElement("div"),houseSuggestions=document.createElement("div");
function setupAddressSuggestions(input,box){box.className="gar-suggestions hidden";box.setAttribute("role","listbox");input.insertAdjacentElement("afterend",box);}
setupAddressSuggestions(streetInput,streetSuggestions);setupAddressSuggestions(houseInput,houseSuggestions);
let streetSearchTimer=0,houseSearchTimer=0,streetSearchAbort=null,houseSearchAbort=null;
function hideGarSuggestions(box){box.classList.add("hidden");box.replaceChildren();}
function renderGarSuggestions(box,items,onSelect,emptyText){
 box.replaceChildren();
 if(!items.length){const empty=document.createElement("div");empty.className="gar-suggestion-empty";empty.textContent=emptyText;box.append(empty);}
 for(const item of items){const button=document.createElement("button");button.type="button";button.className="gar-suggestion";button.setAttribute("role","option");button.textContent=item.label;button.addEventListener("click",()=>{onSelect(item);hideGarSuggestions(box);});box.append(button);}
 box.classList.remove("hidden");
}
async function searchGarStreets(query){
 if(streetSearchAbort)streetSearchAbort.abort();streetSearchAbort=new AbortController();
 const response=await fetch(REGISTRATION_API+"/api/address/search?type=street&q="+encodeURIComponent(query),{headers:{"Accept":"application/json"},cache:"no-store",signal:streetSearchAbort.signal});
 const data=await response.json().catch(()=>({}));if(!response.ok||!data.ok)throw new Error(data.error||"Поиск улиц временно недоступен.");return Array.isArray(data.results)?data.results:[];
}
async function searchGarHouses(query){
 if(!selectedStreetId)throw new Error("Сначала выбери улицу из подсказок.");
 if(houseSearchAbort)houseSearchAbort.abort();houseSearchAbort=new AbortController();
 const params=new URLSearchParams({type:"house",streetId:selectedStreetId,q:query});
 const response=await fetch(REGISTRATION_API+"/api/address/search?"+params.toString(),{headers:{"Accept":"application/json"},cache:"no-store",signal:houseSearchAbort.signal});
 const data=await response.json().catch(()=>({}));if(!response.ok||!data.ok)throw new Error(data.error||"Поиск домов временно недоступен.");return Array.isArray(data.results)?data.results:[];
}
streetInput.disabled=false;streetInput.readOnly=false;streetInput.removeAttribute("disabled");streetInput.removeAttribute("readonly");streetInput.setAttribute("aria-disabled","false");
houseInput.disabled=false;houseInput.readOnly=false;houseInput.removeAttribute("disabled");houseInput.removeAttribute("readonly");houseInput.setAttribute("aria-disabled","false");
streetInput.placeholder="Начни вводить улицу";
houseInput.placeholder="Сначала выбери улицу";
streetInput.addEventListener("input",()=>{
 const query=streetInput.value.trim();selectedStreetId="";selectedStreet="";selectedHouse="";selectedHouseId="";selectedDeliveryPoint=null;selectedDeliveryProof="";houseInput.value="";hideGarSuggestions(houseSuggestions);saveDeliveryAddress();
 clearTimeout(streetSearchTimer);if(query.length<2){hideGarSuggestions(streetSuggestions);return;}
 streetSearchTimer=setTimeout(async()=>{try{const results=await searchGarStreets(query);renderGarSuggestions(streetSuggestions,results.map(x=>({...x,label:x.label||x.name+" "+x.type})),item=>{selectedStreetId=item.id;selectedStreet=item.name+" "+item.type;streetInput.value=item.label||selectedStreet;houseInput.value="";selectedHouse="";selectedHouseId="";selectedDeliveryPoint=null;saveDeliveryAddress();houseInput.focus();},"Улица не найдена.");}catch(error){if(error.name!=="AbortError")showToast("Поиск улиц",error.message||"Не удалось выполнить поиск.");}},220);
});
houseInput.addEventListener("focus",()=>{if(addressMode!=="manual"&&!selectedStreetId&&streetInput.value.trim())showToast("Выбери улицу","В режиме карты сначала выбери улицу из подсказок.");});
houseInput.addEventListener("input",()=>{
 const query=houseInput.value.trim();selectedHouse="";selectedHouseId="";selectedDeliveryPoint=null;selectedDeliveryProof="";saveDeliveryAddress();
 clearTimeout(houseSearchTimer);if(!query||!streetInput.value.trim()){hideGarSuggestions(houseSuggestions);return;}
 houseSearchTimer=setTimeout(async()=>{try{
  if(!selectedStreetId){
   const typedStreet=streetInput.value.trim();
   const matches=await searchGarStreets(typedStreet);
   const normalize=value=>String(value||"").toLocaleLowerCase("ru").replace(/ё/g,"е").replace(/[.,;:()"'«»]/g," ").replace(/\s+/g," ").trim();
   const exact=matches.filter(item=>[item.label,item.name+" "+item.type,item.type+" "+item.name,item.name].some(value=>normalize(value)===normalize(typedStreet)));
   if(exact.length!==1){hideGarSuggestions(houseSuggestions);return;}
   selectedStreetId=String(exact[0].id);selectedStreet=exact[0].name+" "+exact[0].type;
  }
  const results=await searchGarHouses(query);
  renderGarSuggestions(houseSuggestions,results.map(x=>({...x,label:x.label||"д. "+x.number})),item=>{selectedHouse=item.label||"д. "+item.number;selectedHouseId=item.id;houseInput.value=selectedHouse;selectedDeliveryPoint=null;selectedDeliveryProof="";saveDeliveryAddress();if(addressMode==="manual")verifyManualDeliveryAddress();},"Дом не найден.");
 }catch(error){if(error.name!=="AbortError")showToast("Поиск домов",error.message||"Не удалось выполнить поиск.");}},180);
});
// Подсказки необязательны: при уходе из поля дома проверяем введённые вручную улицу и дом.
// Сервер сам сопоставляет текст с ГАР, получает координаты и проверяет зону доставки.
houseInput.addEventListener("blur",()=>{
 if(addressMode!=="manual"||!streetInput.value.trim()||!houseInput.value.trim())return;
 clearTimeout(houseSearchTimer);
 setTimeout(()=>{if(addressMode==="manual"&&document.activeElement!==houseInput)verifyManualDeliveryAddress();},120);
});
streetInput.addEventListener("blur",()=>{
 if(addressMode!=="manual"||!streetInput.value.trim()||!houseInput.value.trim())return;
 setTimeout(()=>{if(addressMode==="manual"&&document.activeElement!==streetInput)verifyManualDeliveryAddress();},120);
});
document.addEventListener("click",event=>{if(!streetSuggestions.contains(event.target)&&event.target!==streetInput)hideGarSuggestions(streetSuggestions);if(!houseSuggestions.contains(event.target)&&event.target!==houseInput)hideGarSuggestions(houseSuggestions);});

const CHECKOUT_DRAFT_KEY="broasted_checkout_draft_v1"+identitySuffix();
function saveCheckoutDraft(){
 try{
  const draft={version:1,mode,pickupTimeMode,pickupTime:document.getElementById("pickupTime")?.value||"",customer:document.getElementById("customer")?.value||"",comment:document.getElementById("comment")?.value||"",address:captureAddress(),selectedAddress:document.getElementById("savedAddressSelect")?.value||""};
  localStorage.setItem(CHECKOUT_DRAFT_KEY,JSON.stringify(draft));
 }catch(error){console.warn("BROASTED checkout draft could not be saved:",String(error?.name||"Error"));}
}
function restoreCheckoutDraft(){
 try{
  const draft=JSON.parse(localStorage.getItem(CHECKOUT_DRAFT_KEY)||"null");
  if(!draft||draft.version!==1)return false;
  if(draft.mode==="pickup"||draft.mode==="delivery")mode=draft.mode;
  if(draft.pickupTimeMode==="ASAP"||draft.pickupTimeMode==="scheduled")pickupTimeMode=draft.pickupTimeMode;
  if(typeof draft.pickupTime==="string")document.getElementById("pickupTime").value=draft.pickupTime;
  if(typeof draft.customer==="string")document.getElementById("customer").value=draft.customer;
  if(typeof draft.comment==="string")document.getElementById("comment").value=draft.comment;
  if(draft.address&&typeof draft.address==="object"){
   addressFieldIds.forEach(id=>{const el=document.getElementById(id);if(el&&typeof draft.address[id]==="string")el.value=draft.address[id];});
   selectedStreet=typeof draft.address.selectedStreet==="string"?draft.address.selectedStreet:streetInput.value.trim();
   selectedStreetId=typeof draft.address.selectedStreetId==="string"?draft.address.selectedStreetId:"";
   selectedHouse=houseInput.value.trim();
   selectedHouseId=typeof draft.address.selectedHouseId==="string"?draft.address.selectedHouseId:"";
   addressMode="map";
   const point=draft.address.deliveryPoint;
   selectedDeliveryPoint=draft.address.addressMode!=="manual"&&point&&Number.isFinite(Number(point.lat))&&Number.isFinite(Number(point.lon))?{lat:Number(point.lat),lon:Number(point.lon)}:null;
  }
  document.querySelectorAll("[data-mode]").forEach(button=>button.classList.toggle("selected",button.dataset.mode===mode));
  addressWrap.classList.toggle("hidden",mode!=="delivery");
  renderPickupTimeOptions();
  const savedAddressSelect=document.getElementById("savedAddressSelect");
  if(savedAddressSelect&&typeof draft.selectedAddress==="string")savedAddressSelect.value=draft.selectedAddress;
  const hasCart=Object.values(cart).some(quantity=>quantity>0);
  if(hasCart)document.getElementById("checkout").classList.remove("hidden");
  return true;
 }catch(error){console.warn("BROASTED checkout draft restore failed:",String(error?.name||"Error"));return false;}
}
restoreCheckoutDraft();
// Delivery is map-only. Legacy manually entered addresses must be selected again on the map.
setDeliveryAddressMode("map");
["customer","comment","pickupTime"].forEach(id=>{const field=document.getElementById(id);if(field){field.addEventListener("input",saveCheckoutDraft);field.addEventListener("change",saveCheckoutDraft);}});
addressFieldIds.forEach(id=>{const el=document.getElementById(id);if(el)el.addEventListener("input",saveCheckoutDraft);});
document.querySelectorAll("[data-mode],[data-pickup-mode]").forEach(button=>button.addEventListener("click",saveCheckoutDraft));
window.addEventListener("pagehide",saveCheckoutDraft);
addressFieldIds.forEach(id=>{const el=document.getElementById(id);if(el)el.addEventListener("input",saveDeliveryAddress);});
[entranceInput,floorInput,apartmentInput].forEach(el=>el.addEventListener("input",()=>{const value=el.value.replace(/[^0-9А-Яа-яA-Za-z]/g,"");const match=/^(\d+)([А-Яа-яA-Za-z]?)/.exec(value);el.value=match?match[1]+match[2]:"";saveDeliveryAddress();}));
window.addEventListener("pagehide",saveDeliveryAddress);
const SAVED_ADDRESSES_KEY="broasted_saved_addresses_v1"+identitySuffix();
function loadNamedAddresses(){try{const list=JSON.parse(localStorage.getItem(SAVED_ADDRESSES_KEY)||"[]");return Array.isArray(list)?list.filter(x=>x&&typeof x.name==="string"&&x.values&&typeof x.values==="object"):[];}catch{return [];}}
let namedAddresses=loadNamedAddresses();
function persistNamedAddresses(){try{localStorage.setItem(SAVED_ADDRESSES_KEY,JSON.stringify(namedAddresses));}catch{alert("Не удалось сохранить адреса на этом устройстве.");}}
function captureAddress(){const values={};addressFieldIds.forEach(id=>{const el=document.getElementById(id);if(el)values[id]=el.value;});values.selectedStreet=selectedStreet;values.selectedStreetId=selectedStreetId;values.selectedHouseId=selectedHouseId;values.addressMode=addressMode;values.deliveryPoint=selectedDeliveryPoint;return values;}
function renderNamedAddresses(selected=""){const select=document.getElementById("savedAddressSelect"),picker=document.getElementById("namedAddressPickerRow"),single=document.getElementById("singleSavedAddressRow"),singleName=document.getElementById("singleSavedAddressName"),add=document.getElementById("addAnotherAddress"),editor=document.getElementById("savedAddressEditorRow");if(!select||!picker||!single||!add||!editor)return;const count=namedAddresses.length;single.classList.toggle("hidden",count!==1);picker.classList.toggle("hidden",count<2);add.classList.toggle("hidden",count===0);editor.classList.toggle("hidden",count>0);if(count===1)singleName.textContent="Адрес доставки: "+namedAddresses[0].name;select.innerHTML='<option value="">Выберите адрес доставки</option>'+namedAddresses.map((item,index)=>'<option value="'+index+'">'+safeText(item.name)+'</option>').join("");select.value=count>1?selected:"";}
function applyNamedAddress(index){const item=namedAddresses[index];if(!item)return;addressFieldIds.forEach(id=>{const el=document.getElementById(id);if(el)el.value=typeof item.values[id]==="string"?item.values[id]:"";});selectedStreet=typeof item.values.selectedStreet==="string"?item.values.selectedStreet:streetInput.value.trim();selectedStreetId=typeof item.values.selectedStreetId==="string"?item.values.selectedStreetId:"";selectedHouse=houseInput.value.trim();selectedHouseId=typeof item.values.selectedHouseId==="string"?item.values.selectedHouseId:"";addressMode="map";selectedDeliveryPoint=item.values.addressMode!=="manual"&&item.values.deliveryPoint&&Number.isFinite(Number(item.values.deliveryPoint.lat))&&Number.isFinite(Number(item.values.deliveryPoint.lon))?{lat:Number(item.values.deliveryPoint.lat),lon:Number(item.values.deliveryPoint.lon)}:null;saveDeliveryAddress();saveCheckoutDraft();showToast("Адрес выбран",item.name);}
renderNamedAddresses();
try{const draft=JSON.parse(localStorage.getItem(CHECKOUT_DRAFT_KEY)||"null");const select=document.getElementById("savedAddressSelect");if(select&&typeof draft?.selectedAddress==="string")select.value=draft.selectedAddress;}catch{}
document.getElementById("savedAddressSelect")?.addEventListener("change",saveCheckoutDraft);
document.getElementById("saveNamedAddress").addEventListener("click",()=>{const name=document.getElementById("savedAddressName").value.trim(),values=captureAddress();if(name.length<2){alert("Укажи название адреса, например «Дом» или «Работа».");return;}if(!values.streetInput?.trim()||!values.houseInput?.trim()||!values.deliveryPoint){alert("Сначала выбери точку на карте и укажи улицу и дом.");return;}const existing=namedAddresses.findIndex(x=>x.name.toLocaleLowerCase()===name.toLocaleLowerCase()),entry={name,values};if(existing>=0){if(!confirm("Адрес с таким названием уже есть. Обновить его?"))return;namedAddresses[existing]=entry;}else namedAddresses.push(entry);persistNamedAddresses();renderNamedAddresses(namedAddresses.length>1?String(Math.max(0,namedAddresses.length-1)):"");document.getElementById("savedAddressName").value="";document.getElementById("savedAddressEditorRow").classList.add("hidden");showToast("Адрес сохранён",name);});
document.getElementById("savedAddressSelect").addEventListener("change",event=>{if(event.target.value!=="")applyNamedAddress(Number(event.target.value));});
document.getElementById("deleteSingleAddress").addEventListener("click",()=>{if(namedAddresses.length!==1)return;const item=namedAddresses[0];if(!confirm('Удалить адрес «'+item.name+'»?'))return;namedAddresses=[];persistNamedAddresses();renderNamedAddresses();document.getElementById("savedAddressEditorRow").classList.remove("hidden");showToast("Адрес удалён",item.name);});
document.getElementById("addAnotherAddress").addEventListener("click",()=>{document.getElementById("savedAddressEditorRow").classList.remove("hidden");document.getElementById("savedAddressName").focus();});
document.getElementById("deleteNamedAddress").addEventListener("click",()=>{const select=document.getElementById("savedAddressSelect");if(select.value===""){alert("Сначала выбери адрес для удаления.");return;}const index=Number(select.value),item=namedAddresses[index];if(!item||!confirm('Удалить адрес «'+item.name+'»?'))return;namedAddresses.splice(index,1);persistNamedAddresses();renderNamedAddresses();if(!namedAddresses.length)document.getElementById("savedAddressEditorRow").classList.remove("hidden");showToast("Адрес удалён",item.name);});

async function verifyMapDeliveryAddress(){
 const point=selectedDeliveryPoint;
 if(!point||!Number.isFinite(Number(point.lat))||!Number.isFinite(Number(point.lon)))return false;
 const status=document.getElementById("mapAddressStatus");
 if(status)status.textContent="Повторно проверяем выбранный дом и зону доставки…";
 try{
  const initData=window.Telegram?.WebApp?.initData;
  const response=await fetch(REGISTRATION_API+"/api/delivery/verify-map",{method:"POST",headers:{"Content-Type":"application/json","Accept":"application/json"},cache:"no-store",body:JSON.stringify({initData,lat:Number(point.lat),lon:Number(point.lon)})});
  const data=await response.json().catch(()=>({}));
  if(!response.ok||!data.ok||!data.verified||!data.insideZone)throw new Error(data.error||"Адрес больше не подтверждён.");
  selectedStreet=String(data.street||"");selectedHouse=String(data.house||"");
  streetInput.value=selectedStreet;houseInput.value=selectedHouse;
  selectedStreetId="map";selectedHouseId="map";selectedDeliveryProof=String(data.proof||"");
  if(status)status.textContent="✓ "+selectedStreet+", дом "+selectedHouse+" · адрес подтверждён и находится в зоне доставки";document.getElementById("deliveryDetailsFields")?.classList.remove("hidden");
  saveDeliveryAddress();return true;
 }catch(error){selectedDeliveryProof="";if(status)status.textContent=error.message||"Не удалось подтвердить адрес.";saveDeliveryAddress();return false;}
}
async function verifyManualDeliveryAddress(){
 const status=document.getElementById("mapAddressStatus");
 const streetText=streetInput.value.trim(),houseText=houseInput.value.trim();
 if(!streetText||!houseText){selectedDeliveryPoint=null;if(status)status.textContent="Введи улицу и номер дома.";return false;}
 if(status)status.textContent="Проверяем адрес и зону доставки…";
 const initData=window.Telegram?.WebApp?.initData;
 try{
  const response=await fetch(REGISTRATION_API+"/api/delivery/verify-manual",{method:"POST",headers:{"Content-Type":"application/json","Accept":"application/json"},cache:"no-store",body:JSON.stringify({initData,streetId:selectedStreetId,houseId:selectedHouseId,street:streetText,house:houseText})});
  const data=await response.json().catch(()=>({}));
  if(!response.ok||!data.ok||!data.verified||!data.insideZone)throw new Error(data.error||"Адрес не подтверждён.");
  selectedStreetId=String(data.street?.id||selectedStreetId||"");selectedHouseId=String(data.house?.id||selectedHouseId||"");
  selectedStreet=String(data.street||streetText).trim();selectedHouse=String(data.house||houseText).trim();streetInput.value=selectedStreet;houseInput.value=selectedHouse;
  selectedDeliveryPoint={lat:Number(data.point.lat),lon:Number(data.point.lon)};selectedDeliveryProof=String(data.proof||"");
  if(status)status.textContent="✓ Адрес существует и находится в зоне доставки: "+data.matchedAddress;document.getElementById("deliveryDetailsFields")?.classList.remove("hidden");
  saveDeliveryAddress();return true;
 }catch(error){selectedDeliveryPoint=null;selectedDeliveryProof="";if(status)status.textContent=error.message||"Не удалось подтвердить адрес.";saveDeliveryAddress();return false;}
}
function setDeliveryAddressMode(next){
 addressMode=next==="manual"?"manual":"map";
 document.querySelectorAll("[data-address-mode]").forEach(button=>button.classList.toggle("selected",button.dataset.addressMode===addressMode));
 const manualFields=document.getElementById("manualDeliveryAddressFields");
 if(manualFields)manualFields.classList.toggle("hidden",addressMode!=="manual");const detailsFields=document.getElementById("deliveryDetailsFields");if(detailsFields)detailsFields.classList.toggle("hidden",!(addressMode==="manual"||(addressMode==="map"&&!!selectedDeliveryPoint)));
 const mapAction=document.getElementById("openDeliveryMap");
 if(mapAction){mapAction.classList.remove("hidden");mapAction.textContent=addressMode==="manual"?"← Вернуться к карте":"◎ Выбрать дом на карте";}
 const status=document.getElementById("mapAddressStatus");
 if(addressMode==="map"){
  if(status)status.textContent=selectedDeliveryPoint?"✓ Адрес выбран на карте.":"Выберите дом на карте и подтвердите адрес.";
 }else{
  selectedDeliveryPoint=null;selectedDeliveryProof="";selectedStreetId="";selectedHouseId="";
  if(status)status.textContent="Введите улицу и номер дома. Мы проверим адрес и его положение относительно зоны доставки.";
 }
 saveDeliveryAddress();
}
document.querySelectorAll("[data-address-mode]").forEach(button=>button.addEventListener("click",()=>setDeliveryAddressMode(button.dataset.addressMode)));
setDeliveryAddressMode("map");

const DELIVERY_MAP_DEFAULT={lat:59.8930,lon:30.4494};
function currentMapPoint(){if(!deliveryMap)return DELIVERY_MAP_DEFAULT;const c=deliveryMap.getCenter();return {lat:c.lat,lon:c.lng};}
function deliveryPointInRing(point,ring){let inside=false;for(let i=0,j=ring.length-1;i<ring.length;j=i++){const a=ring[i],b=ring[j],cross=(point[0]-a[0])*(b[1]-a[1])-(point[1]-a[1])*(b[0]-a[0]);if(Math.abs(cross)<1e-10&&point[0]>=Math.min(a[0],b[0])-1e-10&&point[0]<=Math.max(a[0],b[0])+1e-10&&point[1]>=Math.min(a[1],b[1])-1e-10&&point[1]<=Math.max(a[1],b[1])+1e-10)return true;if(((a[1]>point[1])!==(b[1]>point[1]))&&(point[0]<(b[0]-a[0])*(point[1]-a[1])/(b[1]-a[1])+a[0]))inside=!inside;}return inside;}
function deliveryPointInPolygon(point,rings){if(!rings?.length||!deliveryPointInRing(point,rings[0]))return false;for(let i=1;i<rings.length;i++)if(deliveryPointInRing(point,rings[i]))return false;return true;}
function deliveryPointInGeometry(point,g){if(!g)return false;if(g.type==="Polygon")return deliveryPointInPolygon(point,g.coordinates);if(g.type==="MultiPolygon")return g.coordinates.some(poly=>deliveryPointInPolygon(point,poly));return false;}
function isCurrentPointInside(){const p=currentMapPoint();return deliveryZones.some(z=>deliveryPointInGeometry([p.lon,p.lat],z.geometry||z));}
function updateMapHint(){const p=currentMapPoint(),inside=isCurrentPointInside(),hint=document.getElementById("deliveryMapHint"),button=document.getElementById("confirmDeliveryMap");if(hint)hint.textContent=inside?"✓ Точка находится внутри зоны доставки.":"✕ Точка за пределами зоны доставки — перемести карту.";if(button){button.disabled=!inside;button.textContent=inside?"Подтвердить адрес":"Выбери точку внутри зоны";}}
function ensureDeliveryMap(){if(typeof L==="undefined")throw new Error("Не удалось загрузить карту. Проверь подключение.");if(deliveryMap)return deliveryMap;deliveryMap=L.map("deliveryMap",{zoomControl:false,attributionControl:true}).setView([DELIVERY_MAP_DEFAULT.lat,DELIVERY_MAP_DEFAULT.lon],16);L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:19,attribution:'© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'}).addTo(deliveryMap);L.control.zoom({position:"bottomleft"}).addTo(deliveryMap);deliveryMap.on("moveend",updateMapHint);return deliveryMap;}
async function loadDeliveryZones(){const response=await fetch(REGISTRATION_API+"/api/delivery/zones",{cache:"no-store"}),data=await response.json().catch(()=>({}));if(!response.ok||!data.ok)throw new Error(data.error||"Не удалось загрузить зону доставки.");deliveryZones=Array.isArray(data.zones)?data.zones:[];if(!deliveryZones.length)throw new Error("Зона доставки ещё не опубликована.");if(deliveryZoneLayer){deliveryMap.removeLayer(deliveryZoneLayer);deliveryZoneLayer=null;}const featureCollection={type:"FeatureCollection",features:deliveryZones.map(zone=>({type:"Feature",properties:{name:zone.name},geometry:zone.geometry||zone}))};deliveryZoneLayer=L.geoJSON(featureCollection,{style:{color:"#e21b35",weight:3,fillColor:"#e21b35",fillOpacity:.16}}).addTo(deliveryMap);return deliveryZoneLayer;}
function setLocationButtonBusy(busy){const button=document.getElementById("locateDeliveryMap");if(button){button.disabled=busy;button.textContent=busy?"…":"◎";}}
function applyUserLocation(lat,lon){if(!Number.isFinite(lat)||!Number.isFinite(lon))throw new Error("Геолокация вернула некорректные координаты");deliveryMap.setView([lat,lon],18,{animate:true});setTimeout(()=>{deliveryMap.invalidateSize();updateMapHint();},120);}
function moveMapToUser(){setLocationButtonBusy(true);const finish=()=>setLocationButtonBusy(false),fail=()=>{finish();showToast("Не удалось определить геолокацию","Проверь разрешение на геолокацию или выбери точку вручную.");};try{const manager=window.Telegram?.WebApp?.LocationManager;if(manager&&typeof manager.init==="function"&&typeof manager.getLocation==="function"){manager.init(()=>manager.getLocation(location=>{if(location&&Number.isFinite(Number(location.latitude))&&Number.isFinite(Number(location.longitude))){applyUserLocation(Number(location.latitude),Number(location.longitude));finish();}else fail();}));return;}if(!navigator.geolocation){fail();return;}navigator.geolocation.getCurrentPosition(position=>{applyUserLocation(position.coords.latitude,position.coords.longitude);finish();},fail,{enableHighAccuracy:false,timeout:10000,maximumAge:120000});}catch{fail();}}
async function openDeliveryMap(){const overlay=document.getElementById("deliveryMapOverlay");overlay.classList.add("open");try{ensureDeliveryMap();await loadDeliveryZones();const center=selectedDeliveryPoint||DELIVERY_MAP_DEFAULT;if(selectedDeliveryPoint)deliveryMap.setView([center.lat,center.lon],18);else deliveryMap.fitBounds(deliveryZoneLayer.getBounds(),{padding:[24,24],maxZoom:17});setTimeout(()=>{deliveryMap.invalidateSize();updateMapHint();},180);}catch(error){overlay.classList.remove("open");alert(error.message||"Не удалось открыть карту.");}}
async function confirmMapDeliveryPoint(){const point=currentMapPoint(),button=document.getElementById("confirmDeliveryMap");if(!deliveryZones.length||!isCurrentPointInside()){updateMapHint();return;}button.disabled=true;button.textContent="Проверяем дом…";try{const initData=window.Telegram?.WebApp?.initData;if(!initData)throw new Error("Открой приложение через Telegram.");const response=await fetch(REGISTRATION_API+"/api/delivery/verify-map",{method:"POST",headers:{"Content-Type":"application/json","Accept":"application/json"},cache:"no-store",body:JSON.stringify({initData,lat:point.lat,lon:point.lon})});const data=await response.json().catch(()=>({}));if(!response.ok||!data.ok||!data.verified||!data.insideZone)throw new Error(data.error||"Не удалось подтвердить адрес на карте.");const street=String(data.street||"").trim(),house=String(data.house||"").trim();if(!street||!house)throw new Error("Не удалось определить этот дом. Передвинь карту точнее и попробуй ещё раз.");addressMode="map";selectedDeliveryPoint={lat:Number(data.point.lat),lon:Number(data.point.lon)};selectedStreet=street;selectedHouse=house;selectedStreetId="map";selectedHouseId="map";selectedDeliveryProof=String(data.proof||"");streetInput.value=street;houseInput.value=house;setDeliveryAddressMode("map");saveDeliveryAddress();const status=document.getElementById("mapAddressStatus");if(status)status.textContent="✓ "+street+", дом "+house+" · адрес подтверждён и находится в зоне доставки";document.getElementById("deliveryMapOverlay").classList.remove("open");showToast("Дом подтверждён",street+", "+house);}catch(error){showToast("Адрес не подтверждён",error.message||"Передвинь карту на нужный дом и попробуй ещё раз.");}finally{button.disabled=false;button.textContent="Подтвердить адрес";updateMapHint();}}
document.getElementById("openDeliveryMap").addEventListener("click",openDeliveryMap);
document.getElementById("closeDeliveryMap").addEventListener("click",()=>document.getElementById("deliveryMapOverlay").classList.remove("open"));
document.getElementById("locateDeliveryMap").addEventListener("click",moveMapToUser);
document.getElementById("confirmDeliveryMap").addEventListener("click",confirmMapDeliveryPoint);
if(window.Telegram?.WebApp){Telegram.WebApp.ready();Telegram.WebApp.expand();}
const STOP_KEY="broasted_product_stoplist_v1";
let stoppedProducts={};
try{stoppedProducts=JSON.parse(localStorage.getItem(STOP_KEY)||"{}");if(!stoppedProducts||typeof stoppedProducts!=="object")stoppedProducts={};}catch{stoppedProducts={};}
function saveStopList(){try{localStorage.setItem(STOP_KEY,JSON.stringify(stoppedProducts));}catch{alert("Не удалось сохранить стоп-лист на этом устройстве.");}}
function isProductStopped(id){const entry=stoppedProducts[id];if(!entry)return false;if(entry.until&&entry.until<=Date.now()){delete stoppedProducts[id];saveStopList();return false;}return true;}
function isIndefinitelyStopped(id){const entry=stoppedProducts[id];return Boolean(entry&&!entry.until);}
function stopTimeLabel(entry){if(!entry.until)return "Бессрочно";const left=entry.until-Date.now();if(left<=0)return "Срок истёк";const mins=Math.ceil(left/60000);if(mins<60)return "Осталось примерно "+mins+" мин.";const hours=Math.floor(mins/60),rest=mins%60;return "Осталось примерно "+hours+" ч. "+(rest?rest+" мин.":"");}
const STOCK_KEY="broasted_product_stock_v1";let productStocks={};try{productStocks=JSON.parse(localStorage.getItem(STOCK_KEY)||"{}");if(!productStocks||typeof productStocks!=="object"||Array.isArray(productStocks))productStocks={};}catch{productStocks={};}
function saveStocks(){try{localStorage.setItem(STOCK_KEY,JSON.stringify(productStocks));}catch{showToast("Не удалось сохранить остатки","Проверьте память устройства.");}persistSharedMenu();}
function getStock(id){const value=productStocks[String(id)];return Number.isInteger(value)&&value>=0?value:null;}
function stockLabel(id){const value=getStock(id);return value===null?"":value===0?"Закончился":"Осталось: "+value+" шт.";}
function canAddProduct(id){const stock=getStock(id);return stock===null||(cart[String(id)]||0)<stock;}
function tryAddToCart(id,refreshMenu=true){const product=products.find(x=>String(x.id)===String(id));if(!product||!isRestaurantOpen())return false;if(isProductStopped(id)){showToast("Позиция недоступна",product.n+" сейчас в стоп-листе.");return false;}if(!canAddProduct(id)){showToast("Недостаточно остатка",product.n+": доступно "+Math.max(0,(getStock(id)||0)-(cart[String(id)]||0))+" шт.");return false;}cart[id]=(cart[id]||0)+1;updateCart();if(refreshMenu)renderMenu();return true;}
function updateProductQuantityUI(id){const key=String(id),product=products.find(x=>String(x.id)===key);if(!product)return;const qty=Number(cart[key]||0),stopped=isProductStopped(key),stock=getStock(key),out=stock!==null&&stock===0,locked=stopped||out||!canAddProduct(key)||!isRestaurantOpen();const card=[...document.querySelectorAll("[data-product]")].find(node=>node.dataset.product===key);if(card){const food=card.querySelector(".food");let badge=food?.querySelector(".in-cart-badge");if(qty){if(!badge){badge=document.createElement("span");badge.className="in-cart-badge";food.appendChild(badge);}badge.textContent=qty;badge.setAttribute("aria-label","В корзине "+qty);}else badge?.remove();const buy=card.querySelector(".buy"),favorite=buy?.querySelector(".favorite-btn"),control=buy?.querySelector(".qty-stepper,.add");if(buy&&favorite&&control){const markup=qty?'<div class="qty-stepper"><button type="button" data-dec="'+key+'" aria-label="Уменьшить количество">−</button><span class="qty-count">'+qty+'</span><button type="button" data-add="'+key+'" aria-label="Увеличить количество" '+(locked?"disabled":"")+'>+</button></div>':'<button class="add" data-add="'+key+'" '+(locked?"disabled":"")+'>'+(stopped||out?"Нет в наличии":(!isRestaurantOpen()?"Закрыто":(!canAddProduct(key)?"Лимит в корзине":"＋")))+"</button>";control.outerHTML=markup;}}const modal=document.getElementById("productModal");if(!modal.classList.contains("hidden")){const modalCount=modal.querySelector(".product-modal-qty-count"),modalAdd=modal.querySelector("[data-modal-add]");if(modalCount)modalCount.textContent=qty;if(modalAdd)modalAdd.disabled=locked;}}
function renderStockManager(){const target=document.getElementById("stockManager");if(!target)return;target.innerHTML=products.map(product=>{const stock=getStock(product.id);return '<div class="stop-row"><div class="stop-row-top"><div class="admin-product-title">'+productThumbnail(product,48)+'<b>'+safeText(product.n)+'</b></div><span class="muted">'+(stock===null?"Без ограничения":stock===0?'<span class="status">Нет в наличии</span>':"Остаток: "+stock+" шт.")+'</span></div><div class="choice"><input class="field" type="number" min="0" step="1" data-stock-value="'+product.id+'" value="'+(stock===null?"":stock)+'" placeholder="Количество · пусто = без лимита"><button data-save-stock="'+product.id+'">Сохранить</button></div></div>';}).join("")||'<p class="muted">В меню пока нет товаров.</p>';}

function renderProductManager(){const target=document.getElementById("productManager");if(!target)return;target.innerHTML=products.map(product=>'<div class="product-admin-row" style="align-items:center;gap:8px;flex-wrap:wrap"><span class="admin-product-title" style="flex:1;min-width:130px">'+productThumbnail(product,48)+'<span><b>'+safeText(product.n)+'</b><br><small class="muted">'+money(product.p)+'</small></span></span><button data-edit-product="'+product.id+'">Изменить</button><button data-remove-product="'+product.id+'">Удалить</button></div>').join("")||'<p class="muted">В меню пока нет блюд.</p>';}
function productThumbnail(product,size=48){const px=Math.max(32,Number(size)||48),src=productImageSource(product);return src?'<img class="admin-product-thumb" src="'+src+'" alt="'+safeText(product.n)+'" style="width:'+px+'px;height:'+px+'px;object-fit:cover">':'<span class="admin-product-thumb image-placeholder" style="width:'+px+'px;height:'+px+'px"></span>';}
function stopProductWeight(product){const weight=String(product.w??"").trim(),unit=String(product.wu||"г").trim();if(weight)return weight+" "+unit;const text=[product.n,product.d,product.composition].filter(Boolean).join(" ");const match=text.match(/(\d+(?:[.,]\d+)?)\s*(г|гр|грамм(?:а|ов)?|кг|мл|л|шт\.?)/i);return match?match[1]+" "+match[2].toLocaleLowerCase("ru-RU"):"Вес не указан";}
function renderStopManager(){const target=document.getElementById("stopManager");if(!target)return;target.innerHTML=products.map(product=>{const entry=stoppedProducts[product.id],active=isProductStopped(product.id),weight=stopProductWeight(product);return '<div class="stop-row"><div class="stop-row-top"><div class="admin-product-title" style="flex:1;min-width:0;align-items:center">'+productThumbnail(product,52)+'<div style="min-width:0"><b style="display:block;line-height:1.35">'+safeText(product.n)+'</b><div style="color:#ff8b98;font-size:13px;font-weight:800;margin-top:3px">'+safeText(weight)+'</div></div></div><span class="muted" style="text-align:right;flex:0 0 auto">'+(active?'<span class="status">В стоп-листе</span>':"Доступно")+(active?' · '+stopTimeLabel(entry):"")+'</span></div><div class="choice"><select data-stop-duration="'+product.id+'"><option value="remove">Убрать из стоп-листа</option><option value="1800000">На 30 минут</option><option value="3600000">На 1 час</option><option value="7200000">На 2 часа</option><option value="86400000">На 24 часа</option><option value="0">Бессрочно</option></select><button data-stop-product="'+product.id+'">Применить</button></div></div>';}).join("");}
function refreshExpiredStops(){let changed=false;for(const id of Object.keys(stoppedProducts)){const entry=stoppedProducts[id];if(entry?.until&&entry.until<=Date.now()){delete stoppedProducts[id];changed=true;}}if(changed){saveStopList();renderMenu();renderStopManager();}}
let serverOrders=[];
const ACCOUNT_HISTORY_IDS_KEY="broasted_account_history_ids_v1"+identitySuffix();
let accountHistoryIds=[];
try{const saved=localStorage.getItem(ACCOUNT_HISTORY_IDS_KEY);accountHistoryIds=saved?JSON.parse(saved):[];if(!Array.isArray(accountHistoryIds))accountHistoryIds=[];}catch{accountHistoryIds=[];}
function saveAccountHistoryIds(){try{localStorage.setItem(ACCOUNT_HISTORY_IDS_KEY,JSON.stringify(accountHistoryIds));}catch{alert("Не удалось обновить историю на этом устройстве.");}}
const ACCOUNT_HISTORY_ORDERS_KEY="broasted_account_history_orders_v1"+identitySuffix();
function localHistoryOrder(order){
 const items=Array.isArray(order?.items)?order.items.map(item=>({id:item.id??null,name:String(item.name||item.n||"Позиция"),price:Number(item.price)||0,qty:Number(item.qty)||0})): [];
 return {id:String(order?.id||order?.orderId||""),createdAt:String(order?.createdAt||""),status:String(order?.status||"pending"),statusUpdatedAt:order?.statusUpdatedAt||null,statusHistory:Array.isArray(order?.statusHistory)?order.statusHistory.map(event=>({status:String(event.status||""),at:event.at||null})):[],mode:order?.mode==="delivery"?"delivery":"pickup",pickupTime:String(order?.pickupTime||"ASAP"),items,total:Number(order?.total)||0};
}
let accountHistoryOrders=[];
try{const savedOrders=localStorage.getItem(ACCOUNT_HISTORY_ORDERS_KEY);accountHistoryOrders=savedOrders?JSON.parse(savedOrders):[];if(!Array.isArray(accountHistoryOrders))accountHistoryOrders=[];accountHistoryOrders=accountHistoryOrders.map(localHistoryOrder).filter(order=>order.id);localStorage.setItem(ACCOUNT_HISTORY_ORDERS_KEY,JSON.stringify(accountHistoryOrders));}catch{accountHistoryOrders=[];}
function saveAccountHistoryOrders(){try{localStorage.setItem(ACCOUNT_HISTORY_ORDERS_KEY,JSON.stringify(accountHistoryOrders.map(localHistoryOrder)));}catch{alert("Не удалось сохранить историю заказов на этом устройстве.");}}
function addOrderToAccountHistory(order){const safeOrder=localHistoryOrder(order);if(!safeOrder.id)return;if(!accountHistoryIds.includes(safeOrder.id)){accountHistoryIds.push(safeOrder.id);saveAccountHistoryIds();}if(!accountHistoryOrders.some(item=>item.id===safeOrder.id)){accountHistoryOrders.push(safeOrder);saveAccountHistoryOrders();}}
function updateAdminBadge(){const count=serverOrders.filter(order=>order.status==="pending").length;const badge=document.getElementById("newOrderCount"),tabBadge=document.getElementById("adminTabOrderCount");if(badge)badge.textContent=count;if(tabBadge)tabBadge.textContent=count;}
let toastTimer;
function showToast(title,message){const toast=document.getElementById("appToast");toast.innerHTML="<strong>"+safeText(title)+"</strong>"+safeText(message);toast.classList.remove("clickable");delete toast.dataset.orderId;toast.classList.add("show");clearTimeout(toastTimer);toastTimer=setTimeout(()=>toast.classList.remove("show"),4200);}function showNewOrderToast(order){const toast=document.getElementById("appToast");toast.innerHTML="<strong> Новый заказ · нажми, чтобы открыть</strong>"+safeText(order.id)+" · "+money(order.total);toast.dataset.orderId=order.id;toast.classList.add("show","clickable");clearTimeout(toastTimer);toastTimer=setTimeout(()=>toast.classList.remove("show","clickable"),10000);}document.getElementById("appToast").addEventListener("click",()=>{const toast=document.getElementById("appToast"),orderId=toast.dataset.orderId;if(!orderId)return;toast.classList.remove("show","clickable");const panel=document.getElementById("adminPanel");panel.classList.remove("hidden");openAdminTab("orders");renderAdmin();renderStopManager();renderStockManager();renderProductManager();renderCategoryManager();setTimeout(()=>{const card=document.getElementById("order-card-"+orderId);if(card){card.scrollIntoView({behavior:"smooth",block:"center"});card.classList.add("order-highlight");setTimeout(()=>card.classList.remove("order-highlight"),2200);}},350);});
let alarmContext=null,alarmTimer=null,alarmEnabled=false;
function playBell(){if(!alarmContext||alarmContext.state!=="running")return;const now=alarmContext.currentTime;[[880,.38],[1320,.27],[1760,.18]].forEach(([frequency,volume],index)=>{const osc=alarmContext.createOscillator(),gain=alarmContext.createGain();osc.type="sine";osc.frequency.setValueAtTime(frequency,now);gain.gain.setValueAtTime(.0001,now);gain.gain.exponentialRampToValueAtTime(volume,now+.018);gain.gain.exponentialRampToValueAtTime(.0001,now+.75);osc.connect(gain);gain.connect(alarmContext.destination);osc.start(now);osc.stop(now+.78);});}
function syncOrderAlarm(){const pending=serverOrders.some(order=>order.status==="pending");if(pending&&alarmEnabled){if(!alarmTimer){playBell();alarmTimer=setInterval(playBell,1500);}}else if(!pending){if(alarmTimer){clearInterval(alarmTimer);alarmTimer=null;}if(alarmContext){alarmContext.close().catch(()=>{});alarmContext=null;}alarmEnabled=false;}}
async function enableOrderAlarm(){try{const AudioContextClass=window.AudioContext||window.webkitAudioContext;if(!AudioContextClass){showToast("Звук недоступен","Браузер не поддерживает аудио.");return;}if(!alarmContext)alarmContext=new AudioContextClass();if(alarmContext.state==="suspended")await alarmContext.resume();alarmEnabled=true;syncOrderAlarm();if(!serverOrders.some(order=>order.status==="pending"))showToast("Сигнал включён","Звук сработает при новом заказе.");}catch(e){showToast("Не удалось включить звук","Проверь настройки звука устройства.");}}
function safeText(value){return String(value??"").replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));}
function orderStatusLabel(status,mode){
 const labels={pending:"Новый",accepted:"Принят",preparing:"Готовится",ready:"Готов",courier:"Передан курьеру",completed:mode==="delivery"?"Доставлен":"Выдан",cancelled:"Отменён"};
 return labels[status]||"Неизвестный статус";
}
function orderNextAction(order){
 const actions={pending:["accepted","Принять заказ"],accepted:["preparing","Начать готовить"],preparing:["ready","Отметить готовым"]};
 if(order.status==="ready")return order.mode==="delivery"?["courier","Передан курьеру"]:["completed","Заказ выдан"];
 if(order.status==="courier"&&order.mode==="delivery")return ["completed","Заказ доставлен"];
 return actions[order.status]||null;
}
function renderAdmin(){
 const target=document.getElementById("adminOrders");
 if(!serverOrders.length){target.innerHTML='<p class="muted">Пока нет заказов. Новые заказы появятся здесь автоматически.</p>';return;}
 target.innerHTML=serverOrders.map(order=>{
  const lines=(order.items||[]).map(item=>'<div class="row"><span>'+safeText(item.name)+' × '+Number(item.qty||0)+'</span><b>'+money(Number(item.price||0)*Number(item.qty||0))+'</b></div>').join("");
  const action=orderNextAction(order);
  const seller=currentAdminAccess?.role==="seller";
  const controls=action?'<button data-order-status="'+safeText(order.orderId)+'" data-next-status="'+action[0]+'">'+action[1]+'</button>':"";
  const cancelButton=!["completed","cancelled"].includes(order.status)?'<button data-order-status="'+safeText(order.orderId)+'" data-next-status="cancelled">Отменить</button>':"";
  return '<article class="admin-order" id="order-card-'+safeText(order.orderId)+'"><h3>'+safeText(order.orderId)+' · <span class="status">'+orderStatusLabel(order.status,order.mode)+'</span></h3><div class="muted">'+safeText(new Date(order.createdAt).toLocaleString("ru-RU"))+' · '+(order.mode==="delivery"?"Доставка":"Самовывоз")+(order.pickupTime&&order.pickupTime!=="ASAP"?' · К '+safeText(order.pickupTime):' · Как можно скорее')+'</div>'+lines+'<div class="row"><b>Итого</b><b>'+money(order.total)+'</b></div><div class="muted">Клиент: '+safeText(order.customer)+' · '+safeText(order.phone)+'</div>'+(order.mode==="delivery"&&order.address?'<div class="muted">Адрес: '+safeText(order.address)+'</div>':'')+(order.mode==="delivery"&&order.deliveryPoint&&Number.isFinite(Number(order.deliveryPoint.lat))&&Number.isFinite(Number(order.deliveryPoint.lon))?'<div class="muted"><a href="https://yandex.ru/maps/?pt='+Number(order.deliveryPoint.lon)+','+Number(order.deliveryPoint.lat)+'&z=17&l=map" target="_blank" rel="noopener noreferrer">Открыть точку доставки на карте</a></div>':'')+(order.comment?'<div class="muted">Комментарий: '+safeText(order.comment)+'</div>':'')+'<div class="admin-actions">'+controls+cancelButton+'</div></article>';
 }).join("");
}
document.querySelectorAll("[data-work-mode]").forEach(button=>button.onclick=async()=>{const previous=workMode,next=button.dataset.workMode;workMode=next;updateWorkStatus();renderMenu();button.disabled=true;try{const result=await adminApi("/api/admin/work-mode",{mode:next});try{localStorage.setItem(WORK_MODE_KEY,next);}catch{}showToast("Режим работы изменён",next==="auto"?"Работаем по расписанию 11:30–22:30":next==="open"?"Приём заказов открыт вручную":"Приём заказов закрыт вручную");}catch(error){workMode=previous;updateWorkStatus();renderMenu();alert("Не удалось изменить режим для всех посетителей. "+(error.message||"Проверь подключение."));}finally{button.disabled=false;}});

let adminDeliveryMap=null,adminDeliveryGroup=null,adminDeliveryReady=false,adminDeliveryDrawing=false,adminDeliveryStroke=[],adminDeliveryPreview=null,adminDeliveryPointerId=null;
function adminDeliveryZones(){return adminDeliveryGroup?adminDeliveryGroup.getLayers().map((layer,i)=>({name:layer.zoneName||("Зона "+(i+1)),geometry:layer.toGeoJSON().geometry})):[];}
function adminDeliveryStatus(message){const el=document.getElementById("adminDeliveryStatus");if(el)el.textContent=message;}
function renderAdminDeliveryZones(){const list=document.getElementById("adminDeliveryZoneList");if(!list)return;const zones=adminDeliveryZones();list.innerHTML="";if(!zones.length){list.textContent="Пока нет зон. Обведи первую на карте.";return;}zones.forEach((zone,index)=>{const row=document.createElement("div");row.className="row";row.style.alignItems="center";const label=document.createElement("span");label.textContent=(index+1)+". "+zone.name;const remove=document.createElement("button");remove.className="chip";remove.type="button";remove.textContent="Удалить";remove.onclick=()=>{const layer=adminDeliveryGroup.getLayers()[index];adminDeliveryGroup.removeLayer(layer);renderAdminDeliveryZones();adminDeliveryStatus("Зона удалена из редактора. Нажми «Опубликовать зоны», чтобы применить изменение.");};row.append(label,remove);list.append(row);});}
function addAdminDeliveryGeometry(zone){const layer=L.geoJSON(zone.geometry||zone,{style:{color:"#e21b35",weight:3,fillColor:"#e21b35",fillOpacity:.16}}).getLayers()[0];if(!layer)return;layer.zoneName=zone.name||("Зона "+(adminDeliveryGroup.getLayers().length+1));layer.setStyle({color:"#e21b35",weight:3,fillColor:"#e21b35",fillOpacity:.16});adminDeliveryGroup.addLayer(layer);}
function stopAdminDeliveryDrawing(){adminDeliveryDrawing=false;adminDeliveryStroke=[];adminDeliveryPointerId=null;adminDeliveryMap?.dragging.enable();document.getElementById("adminDeliveryMap")?.classList.remove("freehand");const button=document.getElementById("adminDeliveryDraw");if(button)button.textContent="✎ Обвести пальцем";if(adminDeliveryPreview&&adminDeliveryMap){adminDeliveryMap.removeLayer(adminDeliveryPreview);adminDeliveryPreview=null;}}
async function initAdminDeliveryEditor(){if(adminDeliveryReady){setTimeout(()=>adminDeliveryMap?.invalidateSize(),120);return;}if(typeof L==="undefined"){adminDeliveryStatus("Не удалось загрузить библиотеку карты.");return;}const mapEl=document.getElementById("adminDeliveryMap");adminDeliveryMap=L.map(mapEl,{doubleClickZoom:false,tap:false}).setView([59.8930,30.4494],16);L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:19,attribution:"© OpenStreetMap"}).addTo(adminDeliveryMap);adminDeliveryGroup=L.featureGroup().addTo(adminDeliveryMap);adminDeliveryReady=true;
 const drawButton=document.getElementById("adminDeliveryDraw");
 drawButton.onclick=()=>{if(adminDeliveryDrawing){stopAdminDeliveryDrawing();adminDeliveryStatus("Режим рисования выключен.");return;}adminDeliveryDrawing=true;adminDeliveryMap.dragging.disable();mapEl.classList.add("freehand");drawButton.textContent="Завершить рисование";adminDeliveryStatus("Проведи пальцем вдоль границы территории одним непрерывным движением. Отпусти палец, чтобы завершить контур.");};
 function latLngFromPointer(event){const rect=mapEl.getBoundingClientRect();return adminDeliveryMap.containerPointToLatLng(L.point(event.clientX-rect.left,event.clientY-rect.top));}
 mapEl.addEventListener("pointerdown",event=>{if(!adminDeliveryDrawing||event.target.closest(".leaflet-control"))return;event.preventDefault();event.stopPropagation();adminDeliveryStroke=[latLngFromPointer(event)];adminDeliveryDrawing=true;adminDeliveryPointerId=event.pointerId;try{mapEl.setPointerCapture(event.pointerId);}catch{}if(adminDeliveryPreview)adminDeliveryMap.removeLayer(adminDeliveryPreview);adminDeliveryPreview=L.polyline(adminDeliveryStroke,{color:"#e21b35",weight:4,opacity:.95}).addTo(adminDeliveryMap);},{capture:true,passive:false});
 mapEl.addEventListener("pointermove",event=>{if(!adminDeliveryDrawing||event.pointerId!==adminDeliveryPointerId||!adminDeliveryStroke.length)return;event.preventDefault();event.stopPropagation();const point=latLngFromPointer(event),last=adminDeliveryStroke[adminDeliveryStroke.length-1];if(adminDeliveryMap.distance(last,point)>2){adminDeliveryStroke.push(point);adminDeliveryPreview?.setLatLngs(adminDeliveryStroke);}},{capture:true,passive:false});
 const finish=event=>{if(!adminDeliveryDrawing||!adminDeliveryStroke.length||(event?.pointerId!==undefined&&event.pointerId!==adminDeliveryPointerId))return;const points=adminDeliveryStroke.slice();if(adminDeliveryPreview){adminDeliveryMap.removeLayer(adminDeliveryPreview);adminDeliveryPreview=null;}adminDeliveryStroke=[];adminDeliveryPointerId=null;if(points.length>=8){const first=points[0],last=points[points.length-1];if(adminDeliveryMap.distance(first,last)>2)points.push(first);const name=prompt("Название зоны доставки:","Зона "+(adminDeliveryGroup.getLayers().length+1));const layer=L.polygon(points,{color:"#e21b35",weight:3,fillColor:"#e21b35",fillOpacity:.16});layer.zoneName=(name||"").trim()||("Зона "+(adminDeliveryGroup.getLayers().length+1));adminDeliveryGroup.addLayer(layer);renderAdminDeliveryZones();adminDeliveryStatus("Зона «"+layer.zoneName+"» добавлена. Нажми «Опубликовать зоны», чтобы покупатели увидели её.");}else adminDeliveryStatus("Контур слишком короткий. Попробуй ещё раз.");};
 mapEl.addEventListener("pointerup",event=>{if(!adminDeliveryDrawing)return;event.preventDefault();event.stopPropagation();finish(event);},{capture:true,passive:false});mapEl.addEventListener("pointercancel",finish,{capture:true});
 document.getElementById("adminDeliveryPublish").onclick=async()=>{const button=document.getElementById("adminDeliveryPublish");button.disabled=true;button.textContent="Публикуем…";try{const result=await adminApi("/api/admin/delivery-zones",{zones:adminDeliveryZones()});adminDeliveryStatus("Опубликовано зон: "+result.count+". Проверка доставки на сервере обновлена.");showToast("Зоны опубликованы","Покупатели увидят новые границы доставки.");}catch(error){adminDeliveryStatus("Не удалось опубликовать зоны: "+(error.message||"ошибка"));}finally{button.disabled=false;button.textContent="Опубликовать зоны";}};
 document.getElementById("adminDeliveryClear").onclick=()=>{if(!confirm("Удалить все зоны? После публикации заказы с доставкой будут временно недоступны."))return;adminDeliveryGroup.clearLayers();renderAdminDeliveryZones();adminDeliveryStatus("Все зоны удалены из редактора. Опубликуй пустой список, чтобы отключить доставку.");};
 try{const response=await fetch(REGISTRATION_API+"/api/delivery/zones",{cache:"no-store"}),data=await response.json();if(!response.ok||!data.ok)throw new Error(data.error||"Ошибка загрузки");adminDeliveryGroup.clearLayers();(data.zones||[]).forEach(addAdminDeliveryGeometry);renderAdminDeliveryZones();if(adminDeliveryGroup.getLayers().length)adminDeliveryMap.fitBounds(adminDeliveryGroup.getBounds(),{padding:[20,20],maxZoom:17});adminDeliveryStatus("Загружено зон: "+adminDeliveryGroup.getLayers().length+". Обводи новые зоны или удали ненужные, затем опубликуй.");}catch(error){adminDeliveryStatus("Не удалось загрузить зоны: "+(error.message||"ошибка"));}setTimeout(()=>adminDeliveryMap.invalidateSize(),150);
}

function openAdminTab(name){const seller=currentAdminAccess?.role==="seller",valid=seller?["orders","stock","stop"]:["orders","products","create","categories","stock","stop","delivery","hours","staff"];const selected=valid.includes(name)?name:"orders";document.querySelectorAll("[data-admin-screen]").forEach(screen=>screen.classList.toggle("hidden",screen.dataset.adminScreen!==selected));document.querySelectorAll("[data-admin-tab]").forEach(tab=>tab.classList.toggle("active",tab.dataset.adminTab===selected));const titles={orders:"Заказы",products:"Товары",create:"Создать товар",categories:"Категории",stock:"Остатки",stop:"Стоп-лист",delivery:"Зона доставки",hours:"Режим работы",staff:"Администраторы"};document.getElementById("adminScreenTitle").textContent=titles[selected];if(selected==="delivery")initAdminDeliveryEditor();}
document.querySelectorAll("[data-admin-tab]").forEach(tab=>tab.onclick=()=>{openAdminTab(tab.dataset.adminTab);if(tab.dataset.adminTab==="staff"&&currentAdminAccess?.allowed)loadAdminContacts();if(tab.dataset.adminTab==="delivery")initAdminDeliveryEditor();});
document.getElementById("closeAdmin").onclick=()=>document.getElementById("adminPanel").classList.add("hidden");
document.getElementById("toggleAdmin").onclick=()=>{const panel=document.getElementById("adminPanel");panel.classList.toggle("hidden");if(!panel.classList.contains("hidden")){openAdminTab("orders");renderAdmin();renderStopManager();renderStockManager();if(currentAdminAccess?.role!=="seller"){renderProductManager();renderCategoryManager();}}};
document.getElementById("addCategory").onclick=()=>{const field=document.getElementById("newCategoryName"),name=field.value.trim();if(!name){alert("Введи название категории.");return;}if(productCategories.some(x=>x.toLocaleLowerCase()===name.toLocaleLowerCase())){alert("Такая категория уже существует.");return;}productCategories.push(name);saveCategories();field.value="";renderCats();renderCategoryManager();showToast("Категория создана",name+" доступна для добавления блюд.");};
document.getElementById("categoryManager").addEventListener("click",event=>{const edit=event.target.closest("[data-edit-category]");if(edit){const oldName=edit.dataset.editCategory,newName=prompt("Новое название категории:",oldName);if(newName===null)return;const trimmed=newName.trim();if(!trimmed){alert("Название категории не может быть пустым.");return;}if(trimmed.toLocaleLowerCase()!==oldName.toLocaleLowerCase()&&productCategories.some(x=>x.toLocaleLowerCase()===trimmed.toLocaleLowerCase())){alert("Категория с таким названием уже существует.");return;}if(trimmed===oldName)return;productCategories=productCategories.map(x=>x===oldName?trimmed:x);products.forEach(p=>{if(p.c===oldName)p.c=trimmed;});if(category===oldName)category=trimmed;saveCategories();saveProducts();renderCats();renderMenu();renderProductManager();renderCategoryManager();showToast("Категория переименована",oldName+" → "+trimmed);return;}const btn=event.target.closest("[data-remove-category]");if(!btn)return;const name=btn.dataset.removeCategory;if(products.some(p=>p.c===name)){alert("Сначала перемести или удали товары из этой категории.");return;}if(!confirm("Удалить категорию «"+name+"»?"))return;productCategories=productCategories.filter(x=>x!==name);if(category===name)category="Все";saveCategories();renderCats();renderCategoryManager();});
document.getElementById("newProductCategory").onchange=()=>{const select=document.getElementById("newProductCategory"),button=document.getElementById("addProduct");button.disabled=!select.value;button.style.opacity=select.value?"1":".5";};
document.getElementById("addProduct").onclick=async()=>{const name=document.getElementById("newProductName").value.trim(),cat=document.getElementById("newProductCategory").value,price=Number(document.getElementById("newProductPrice").value),weight=document.getElementById("newProductWeight").value.trim(),weightUnit=document.getElementById("newProductWeightUnit").value,description=document.getElementById("newProductDescription").value.trim(),composition=document.getElementById("newProductComposition").value.trim(),protein=document.getElementById("newProductProtein").value.trim(),fat=document.getElementById("newProductFat").value.trim(),carbs=document.getElementById("newProductCarbs").value.trim(),calories=document.getElementById("newProductCalories").value.trim();if(!cat){alert("Сначала выбери категорию для нового блюда.");return;}if(!name||!Number.isFinite(price)||price<=0){alert("Укажи название и корректную цену.");return;}if(weight!==""&&(!Number.isFinite(Number(weight))||Number(weight)<=0)){alert("Укажи корректное количество товара.");return;}if([protein,fat,carbs,calories].some(v=>v!==""&&(!Number.isFinite(Number(v))||Number(v)<0))){alert("Показатели КБЖУ должны быть неотрицательными числами.");return;}const id=products.reduce((max,p)=>Math.max(max,Number(p.id)||0),0)+1;let image="";const file=document.getElementById("newProductImage").files[0];if(file){try{image=await compressProductImage(file,id);}catch(error){const original=await loadLocalMenuImage(id);if(original)menuImageData[String(id)]=original;alert(error.message+" Товар будет добавлен без серверной фотографии; оригинал сохранён на устройстве.");}}const hasKbju=[protein,fat,carbs,calories].some(v=>v!=="");const kbju=hasKbju?"К "+(calories||"—")+" ккал · Б "+(protein||"—")+" г · Ж "+(fat||"—")+" г · У "+(carbs||"—")+" г":"";products.push({id,c:cat,n:name,d:description,p:Math.round(price),w:weight,wu:weightUnit,e:"",composition,kbju,image});if(!productCategories.includes(cat)){productCategories.push(cat);saveCategories();}saveProducts();category="Все";renderMenu();renderProductManager();renderStopManager();renderStockManager();renderCategoryManager();["newProductName","newProductPrice","newProductWeight","newProductDescription","newProductComposition","newProductProtein","newProductFat","newProductCarbs","newProductCalories","newProductImage"].forEach(id=>document.getElementById(id).value="");document.getElementById("newProductWeightUnit").value="г";showToast("Блюдо добавлено",name+" появилось в меню.");};
document.getElementById("productManager").addEventListener("change",event=>{const select=event.target.closest("[data-product-category]");if(!select)return;const product=products.find(p=>String(p.id)===select.dataset.productCategory);if(!product)return;product.c=select.value;saveProducts();renderMenu();renderCategoryManager();showToast("Категория изменена",product.n+" перемещено в «"+product.c+"».");});
let editingProductId=null;
function compressProductImage(file,productId){return new Promise((resolve,reject)=>{if(!file?.type?.startsWith("image/")||file.size>15*1024*1024){reject(new Error("Выбери изображение размером до 15 МБ."));return;}const reader=new FileReader();reader.onerror=()=>reject(new Error("Не удалось прочитать фото."));reader.onload=async()=>{try{const original=String(reader.result||"");const backedUp=await saveLocalMenuImage(productId,original);if(!backedUp)throw new Error("Не удалось сохранить исходное фото на устройстве. Серверу оно не отправлялось.");const compressed=await compressMenuImageData(original);if(!compressed)throw new Error("Не удалось подготовить фотографию: "+(lastMenuImageCompressionError||"ошибка обработки")+". Исходник сохранён на устройстве.");resolve(compressed);}catch(error){reject(error instanceof Error?error:new Error("Не удалось обработать фото."));}};reader.readAsDataURL(file);});}
function openProductEditor(id){const p=products.find(x=>String(x.id)===String(id));if(!p)return;editingProductId=String(id);let modal=document.getElementById("editProductModal");if(!modal){modal=document.createElement("div");modal.id="editProductModal";modal.className="product-modal";modal.innerHTML='<div class="product-modal-card"><div class="product-modal-head"><b>Редактирование товара</b><button class="product-modal-close" id="closeEditProduct">Закрыть </button></div><div class="admin-form-grid"><input class="field wide" id="editProductName" placeholder="Название"><select class="field" id="editProductCategory"></select><input class="field" id="editProductPrice" type="number" min="1" placeholder="Цена, ₽"><input class="field" id="editProductWeight" type="number" min="0.1" step="0.1" placeholder="Количество"><select class="field" id="editProductWeightUnit"><option value="г">Граммы (г)</option><option value="кг">Килограммы (кг)</option><option value="мл">Миллилитры (мл)</option><option value="л">Литры (л)</option><option value="шт.">Штуки (шт.)</option></select><input class="field wide" id="editProductDescription" placeholder="Описание"><textarea class="field wide" id="editProductComposition" rows="3" placeholder="Состав"></textarea><input class="field" id="editProductProtein" placeholder="Белки, г"><input class="field" id="editProductFat" placeholder="Жиры, г"><input class="field" id="editProductCarbs" placeholder="Углеводы, г"><input class="field" id="editProductCalories" placeholder="Ккал"><label class="muted wide">Фотография<input class="field" id="editProductImage" type="file" accept="image/*"></label></div><div id="editProductImagePreview" style="margin:10px 0"></div><label class="muted"><input type="checkbox" id="editProductRemoveImage">Удалить фотографию</label><button class="primary" id="saveEditedProduct" style="width:100%;margin-top:14px">Сохранить изменения</button></div>';document.body.appendChild(modal);document.getElementById("closeEditProduct").onclick=()=>modal.classList.add("hidden");document.getElementById("saveEditedProduct").onclick=saveEditedProduct;}const d=productDetails(p),nutrition=parseKbju(p.kbju||"");document.getElementById("editProductName").value=p.n||"";document.getElementById("editProductCategory").innerHTML=productCategories.map(c=>'<option value="'+safeText(c)+'">'+safeText(c)+'</option>').join("");document.getElementById("editProductCategory").value=p.c||"";document.getElementById("editProductPrice").value=p.p||"";document.getElementById("editProductWeight").value=p.w||"";document.getElementById("editProductWeightUnit").value=p.wu||"г";document.getElementById("editProductDescription").value=p.d||"";document.getElementById("editProductComposition").value=p.composition||d.composition||"";["editProductProtein","editProductFat","editProductCarbs","editProductCalories"].forEach((id,i)=>document.getElementById(id).value=[nutrition.protein,nutrition.fat,nutrition.carbs,nutrition.calories][i]||"");document.getElementById("editProductImage").value="";document.getElementById("editProductRemoveImage").checked=false;const previewImage=productImageSource(p);document.getElementById("editProductImagePreview").innerHTML=previewImage?'<img src="'+previewImage+'" style="max-width:100%;max-height:180px;border-radius:12px;object-fit:contain">':'<span class="muted">Фото не загружено</span>';modal.classList.remove("hidden");}
function saveEditedProduct(){const p=products.find(x=>String(x.id)===editingProductId);if(!p)return;const name=document.getElementById("editProductName").value.trim(),cat=document.getElementById("editProductCategory").value,price=Number(document.getElementById("editProductPrice").value);if(!name||!cat||!Number.isFinite(price)||price<=0){alert("Проверь название, категорию и цену.");return;}const vals=["editProductProtein","editProductFat","editProductCarbs","editProductCalories"].map(id=>document.getElementById(id).value.trim());if(vals.some(v=>v!==""&&(!Number.isFinite(Number(v))||Number(v)<0))){alert("Показатели КБЖУ должны быть неотрицательными.");return;}const finish=image=>{p.n=name;p.c=cat;p.p=Math.round(price);p.w=document.getElementById("editProductWeight").value.trim();p.wu=document.getElementById("editProductWeightUnit").value;p.d=document.getElementById("editProductDescription").value.trim();p.composition=document.getElementById("editProductComposition").value.trim();p.kbju="К "+(vals[3]||"—")+" ккал · Б "+(vals[0]||"—")+" г · Ж "+(vals[1]||"—")+" г · У "+(vals[2]||"—")+" г";p.image=document.getElementById("editProductRemoveImage").checked?"":image;saveProducts();renderMenu();renderProductManager();renderStopManager();renderStockManager();renderCategoryManager();document.getElementById("editProductModal").classList.add("hidden");showToast("Товар обновлён",name+" сохранён в общем меню.");};const file=document.getElementById("editProductImage").files[0];if(file)compressProductImage(file,p.id).then(finish).catch(async e=>{const original=await loadLocalMenuImage(p.id);if(original)menuImageData[String(p.id)]=original;alert(e.message+" Исходник сохранён на устройстве; текущая фотография товара не изменена.");});else finish(p.image||"");}
document.getElementById("productManager").addEventListener("click",event=>{const edit=event.target.closest("[data-edit-product]");if(edit){openProductEditor(edit.dataset.editProduct);return;}const btn=event.target.closest("[data-remove-product]");if(!btn)return;const id=String(btn.dataset.removeProduct),product=products.find(p=>String(p.id)===id);if(!product)return;if(!confirm("Удалить «"+product.n+"» из меню?"))return;const index=products.findIndex(p=>String(p.id)===id);if(index<0)return;products.splice(index,1);delete stoppedProducts[id];delete productStocks[id];delete cart[id];saveProducts();saveStopList();saveStocks();updateCart();renderMenu();renderProductManager();renderStopManager();renderStockManager();renderCategoryManager();showToast("Позиция удалена",product.n+" больше не отображается в меню.");});
document.getElementById("enableAlarm").onclick=enableOrderAlarm;
document.getElementById("stockManager").addEventListener("click",async event=>{const button=event.target.closest("[data-save-stock]");if(!button)return;const id=button.dataset.saveStock,input=document.querySelector('[data-stock-value="'+id+'"]'),raw=input?.value.trim(),product=products.find(p=>String(p.id)===id);if(!product)return;let stock=null;if(raw!==""){stock=Number(raw);if(!Number.isInteger(stock)||stock<0){alert("Укажи целое неотрицательное количество.");return;}}button.disabled=true;try{const result=await adminApi("/api/admin/stock",{productId:id,stock});productStocks={...(result.productStocks||{})};try{localStorage.setItem(STOCK_KEY,JSON.stringify(productStocks));}catch{}if(stock!==null&&(cart[id]||0)>stock){cart[id]=stock;if(!cart[id])delete cart[id];updateCart();}renderStockManager();renderMenu();showToast("Остаток обновлён",product.n+": "+(stock===null?"без ограничения":stock+" шт."));}catch(error){alert("Не удалось сохранить остаток: "+(error.message||"ошибка сервера"));}finally{button.disabled=false;}});
document.getElementById("stopManager").addEventListener("click",async event=>{const apply=event.target.closest("[data-stop-product]");if(!apply)return;const id=String(apply.dataset.stopProduct),select=document.querySelector('[data-stop-duration="'+id+'"]'),duration=select?.value;if(!duration)return;const product=products.find(x=>String(x.id)===id);if(!product){alert("Не удалось найти товар. Обнови приложение и попробуй снова.");return;}apply.disabled=true;const original=apply.textContent;apply.textContent="Сохраняем…";try{const result=await adminApi("/api/admin/stoplist",{action:duration==="remove"?"remove":"set",productId:id,durationMs:duration==="remove"?0:Number(duration)});stoppedProducts=result.stoppedProducts||{};saveStopList();renderStopManager();renderMenu();showToast(duration==="remove"?"Позиция снова доступна":"Позиция добавлена в стоп-лист",product.n+(result.notificationSent?" · уведомление отправлено в Telegram":result.notificationSent===false?" · Telegram не подтвердил уведомление":""));}catch(error){apply.disabled=false;apply.textContent=original;alert("Не удалось изменить стоп-лист: "+(error.message||"ошибка сервера"));}});
document.getElementById("adminOrders").addEventListener("click",async event=>{
 const button=event.target.closest("[data-order-status],[data-cancel-order]");
 if(!button)return;
 const orderId=button.dataset.orderStatus||button.dataset.cancelOrder;
 const nextStatus=button.dataset.nextStatus||(button.dataset.cancelOrder?"cancelled":"");
 if(!nextStatus)return;
 if(nextStatus==="cancelled"&&!confirm("Отменить заказ "+orderId+"?"))return;
 const originalText=button.textContent;
 button.disabled=true;button.textContent="Сохраняем…";
 try{
  const result=await adminApi("/api/admin/status",{orderId,status:nextStatus});
  if(!result.ok)throw new Error(result.error||"Сервер не сохранил статус.");
  await syncServerOrderStatuses();
  showToast("Статус обновлён",orderId+" · "+orderStatusLabel(result.order.status));
 }catch(error){button.disabled=false;button.textContent=originalText;alert(error.message||"Не удалось изменить статус заказа.");}
});

(()=>{restoreMenuSnapshot();renderMenu();renderProductManager();renderCategoryManager();updateCart();updateAdminBadge();updateWorkStatus();renderStockManager();openLinkedServerOrder();syncServerOrderStatuses();syncCustomerOrderStatuses();syncSharedStopList();const menuTask=loadSharedMenu().then(()=>{renderMenu();renderProductManager();renderCategoryManager();updateCart();updateWorkStatus();renderStockManager();});const adminTask=initAdminAccess();Promise.allSettled([menuTask,adminTask]).then(()=>{if(currentAdminAccess?.allowed){refreshSharedMenuFromServer().then(async()=>{await restoreLocalMenuImages();await uploadLocalMenuImages();if(!sharedMenuExists)persistSharedMenu();});}});})();setInterval(()=>{refreshExpiredStops();syncServerOrderStatuses();syncCustomerOrderStatuses();},15000);setInterval(()=>{syncSharedStopList();updateWorkStatus();if(!document.hidden&&(!menuFetchedAt||Date.now()-menuFetchedAt>=MENU_REFRESH_INTERVAL))refreshSharedMenuFromServer();},60000);document.addEventListener("visibilitychange",()=>{if(!document.hidden){refreshExpiredStops();syncSharedStopList();updateWorkStatus();syncServerOrderStatuses();syncCustomerOrderStatuses();if(!menuFetchedAt||Date.now()-menuFetchedAt>=MENU_REFRESH_INTERVAL)refreshSharedMenuFromServer();}});
// One controlled scroll to the menu. The sticky header stays visible and categories
// land just below it; CSS smooth scrolling is disabled to avoid competing animations.
let heroMenuScrollFrame=0;
document.addEventListener("click",event=>{
 const link=event.target.closest('a.hero-cta[href="#categories"]');
 if(!link)return;
 const target=document.getElementById("categories");
 if(!target)return;
 event.preventDefault();
 if(heroMenuScrollFrame)cancelAnimationFrame(heroMenuScrollFrame);
 const header=document.querySelector("header");
 const offset=(header?.getBoundingClientRect().height||0)+10;
 const destination=Math.max(0,window.scrollY+target.getBoundingClientRect().top-offset);
 const start=window.scrollY,distance=destination-start;
 const duration=window.matchMedia("(prefers-reduced-motion: reduce)").matches?1:780;
 const started=performance.now();
 const step=now=>{
  const progress=Math.min(1,(now-started)/duration);
  const eased=1-Math.pow(1-progress,3);
  window.scrollTo(0,start+distance*eased);
  if(progress<1)heroMenuScrollFrame=requestAnimationFrame(step);
  else{heroMenuScrollFrame=0;history.replaceState(null,"","#categories");}
 };
 heroMenuScrollFrame=requestAnimationFrame(step);
});

let categoryScrollFrame=0;window.addEventListener("scroll",()=>{if(categoryScrollFrame)return;categoryScrollFrame=requestAnimationFrame(()=>{categoryScrollFrame=0;updateActiveCategory();});},{passive:true});
function syncStickyMenuOffset(){const header=document.querySelector("header");if(header)document.documentElement.style.setProperty("--broasted-header-height",header.getBoundingClientRect().height+"px");}
syncStickyMenuOffset();window.addEventListener("resize",syncStickyMenuOffset,{passive:true});if("ResizeObserver"in window){const header=document.querySelector("header");if(header)new ResizeObserver(syncStickyMenuOffset).observe(header);}
