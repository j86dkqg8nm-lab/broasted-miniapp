const corsHeaders = (origin) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Methods": "POST, OPTIONS, GET",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "600",
  "Cache-Control": "no-store, max-age=0",
  "Pragma": "no-cache",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Vary": "Origin"
});

const MAX_ORDER_REQUEST_BYTES = 64 * 1024;
// A single customer may place multiple legitimate orders close together; this high ceiling only blocks scripted bursts.
const MAX_NEW_ORDERS_PER_MINUTE = 20;
// Admin image uploads are capped at 8 MiB; leave a small margin for JSON/base64 overhead.
const MAX_ADMIN_REQUEST_BYTES = 9 * 1024 * 1024;

async function readJsonBodyLimited(request, maxBytes) {
  const declaredLength = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) return { ok: false, tooLarge: true };
  if (!request.body) return { ok: false, tooLarge: false };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) }; }
  catch { return { ok: false, tooLarge: false }; }
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(origin) }
  });
}

async function googleDriveAccessToken(env) {
  let saved = null;
  if (env.HISTORY_DB) {
    try {
      const row = await env.HISTORY_DB.prepare("SELECT value_json FROM google_drive_oauth WHERE key = ?").bind("refresh-token").first();
      saved = row?.value_json ? JSON.parse(row.value_json) : null;
    } catch {}
  }
  if (!saved && env.PHONE_BOOK) {
    try { saved = await env.PHONE_BOOK.get("google-drive:refresh-token", "json"); } catch {}
  }
  if (!saved?.iv || !saved?.data) throw new Error("Google Drive не подключён.");
  const secretHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.GOOGLE_CLIENT_SECRET || ""));
  const key = await crypto.subtle.importKey("raw", secretHash, {name:"AES-GCM"}, false, ["decrypt"]);
  const decode = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
  const refreshToken = new TextDecoder().decode(await crypto.subtle.decrypt({name:"AES-GCM",iv:decode(saved.iv)},key,decode(saved.data)));
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method:"POST", headers:{"Content-Type":"application/x-www-form-urlencoded"},
    body:new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID,client_secret:env.GOOGLE_CLIENT_SECRET,refresh_token:refreshToken,grant_type:"refresh_token"})
  });
  const payload = await response.json().catch(()=>({}));
  if (!response.ok || !payload.access_token) throw new Error("Google token refresh failed: "+String(payload.error||response.status));
  return payload.access_token;
}
async function googleDriveListFolder(env, folderId) {
  const id = String(folderId || "").trim();
  if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) throw new Error("Некорректный ID папки Google Drive.");
  const token = await googleDriveAccessToken(env);
  const files = [];
  let pageToken = "";
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({
      q: "'" + id + "' in parents and trashed = false",
      pageSize: "1000",
      orderBy: "name",
      fields: "nextPageToken,files(id,name,mimeType,size,modifiedTime)"
    });
    if (pageToken) params.set("pageToken", pageToken);
    const response = await fetch("https://www.googleapis.com/drive/v3/files?" + params.toString(), {
      headers: { Authorization: "Bearer " + token }
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const reason = payload?.error?.message || payload?.error?.status || response.status;
      throw new Error("Google Drive API: " + String(reason).slice(0, 180));
    }
    for (const file of payload.files || []) {
      files.push({
        id: String(file.id || ""),
        name: String(file.name || ""),
        mimeType: String(file.mimeType || ""),
        size: file.size == null ? null : Number(file.size),
        modifiedTime: file.modifiedTime || null
      });
    }
    pageToken = String(payload.nextPageToken || "");
    if (!pageToken) break;
  }
  return { folderId: id, count: files.length, files, truncated: Boolean(pageToken) };
}

const SPB_GAR_DRIVE_FOLDER_ID = "129nv0pbL59gws8NyPVNqsBSZKLkxtMKL";
const SPB_GAR_INDEX_NAME = "spb_gar_index.json.gz";

async function loadSaintPetersburgGarIndex(env) {
  const cacheKey = new Request("https://broasted-orders-api.j86dkqg8nm.workers.dev/__cache/spb-gar-index-v1");
  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) return cached.json();

  const token = await googleDriveAccessToken(env);
  const listing = await googleDriveListFolder(env, SPB_GAR_DRIVE_FOLDER_ID);
  const file = listing.files.find(item => item.name === SPB_GAR_INDEX_NAME);
  if (!file) {
    const error = new Error("Индекс spb_gar_index.json.gz не найден в папке Google Drive. Загрузите файл индекса в папку GAR.");
    error.code = "INDEX_NOT_FOUND";
    throw error;
  }
  if (file.size != null && (file.size < 100 || file.size > 10 * 1024 * 1024)) {
    throw new Error("Размер файла индекса Google Drive не соответствует ожидаемому.");
  }
  const response = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(file.id) + "?alt=media", {
    headers: { Authorization: "Bearer " + token }
  });
  if (!response.ok) throw new Error("Не удалось скачать индекс из Google Drive (HTTP " + response.status + ").");
  const compressed = await response.arrayBuffer();
  if (compressed.byteLength < 100 || compressed.byteLength > 10 * 1024 * 1024) {
    throw new Error("Скачанный индекс имеет недопустимый размер.");
  }
  if (typeof DecompressionStream !== "function") throw new Error("В Worker недоступна распаковка gzip.");
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
  const text = await new Response(stream).text();
  const index = JSON.parse(text);
  if (!index || index.region !== "78" || !Array.isArray(index.streets)) {
    throw new Error("Файл Google Drive не является корректным индексом ГАР Санкт-Петербурга.");
  }
  const cacheResponse = new Response(JSON.stringify(index), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=21600" }
  });
  try { await cache.put(cacheKey, cacheResponse); } catch {}
  return index;
}

function normalizeGarSearch(value) {
  return String(value || "").toLocaleLowerCase("ru")
    .replace(/ё/g, "е")
    .replace(/[.,;:()"'«»]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function handleGarAddressSearch(url, env, origin) {
  const query = normalizeGarSearch(url.searchParams.get("q"));
  const type = String(url.searchParams.get("type") || "street").toLowerCase();
  if (query.length < (type === "house" ? 1 : 2) || query.length > 80) {
    return json({ ok: false, error: "Укажите более точный поисковый запрос." }, 400, origin);
  }
  if (type !== "street" && type !== "house") {
    return json({ ok: false, error: "Неизвестный тип адресного поиска." }, 400, origin);
  }
  try {
    const index = await loadSaintPetersburgGarIndex(env);
    if (type === "street") {
      const matches = [];
      for (const street of index.streets) {
        const name = normalizeGarSearch(street.name);
        const variants = [name, normalizeGarSearch(street.name + " " + street.type), normalizeGarSearch(street.type + " " + street.name)];
        const matched = variants.some(value => value === query || value.startsWith(query) || value.includes(query));
        if (!matched) continue;
        const rank = variants.some(value => value === query) || name === query ? 0 :
          variants.some(value => value.startsWith(query)) || name.startsWith(query) ? 1 : 2;
        matches.push({
          rank,
          item: { id: street.id, name: street.name, type: street.type,
            label: street.name + " " + street.type,
            housesCount: Array.isArray(street.houses) ? street.houses.length : 0 }
        });
      }
      matches.sort((a, b) => a.rank - b.rank ||
        normalizeGarSearch(a.item.name).localeCompare(normalizeGarSearch(b.item.name), "ru"));
      const results = matches.slice(0, 20).map(entry => entry.item);
      return json({ ok: true, type: "street", results, count: results.length }, 200, origin);
    }
    const streetId = String(url.searchParams.get("streetId") || "").slice(0, 80);
    if (!streetId) return json({ ok: false, error: "Для поиска дома сначала выберите улицу." }, 400, origin);
    const street = index.streets.find(item => item.id === streetId);
    if (!street) return json({ ok: false, error: "Улица не найдена в индексе ГАР." }, 404, origin);
    const houseMatches = [];
    for (const house of Array.isArray(street.houses) ? street.houses : []) {
      const number = normalizeGarSearch(house.n);
      const label = normalizeGarSearch(house.a || house.n);
      if (label.includes(query) || number.startsWith(query)) {
        // Exact house numbers must outrank substring matches (e.g. "2" before "22").
        const rank = number === query ? 0 : label === query || label === ("д " + query) ? 1 : number.startsWith(query) ? 2 : 3;
        houseMatches.push({ rank, house });
      }
    }
    houseMatches.sort((a, b) => a.rank - b.rank || normalizeGarSearch(a.house.n).localeCompare(normalizeGarSearch(b.house.n), "ru"));
    const results = houseMatches.slice(0, 30).map(({ house }) => ({
      id: house.id,
      number: house.n,
      label: house.a || ("д. " + house.n),
      components: house.x || []
    }));
    return json({ ok: true, type: "house", street: { id: street.id, name: street.name, type: street.type }, results, count: results.length }, 200, origin);
  } catch (error) {
    const code = error?.code === "INDEX_NOT_FOUND" ? "INDEX_NOT_FOUND" : "GAR_INDEX_UNAVAILABLE";
    console.error("BROASTED GAR address search failed:", String(error?.message || error).slice(0, 180));
    return json({ ok: false, code, error: code === "INDEX_NOT_FOUND" ? "Индекс адресов ещё не загружен в Google Drive." : "Поиск адресов временно недоступен." }, code === "INDEX_NOT_FOUND" ? 503 : 502, origin);
  }
}


function normalizeAddressPart(value) {
  return String(value || "").toLocaleLowerCase("ru").replace(/ё/g,"е").replace(/[.,;:()"'«»]/g," ").replace(/\s+/g," ").trim();
}
async function resolveGarManualAddress(env, streetId, houseId, streetText, houseText) {
  const index=await loadSaintPetersburgGarIndex(env);
  let safeStreetId=String(streetId||"").trim().slice(0,80);
  let safeHouseId=String(houseId||"").trim().slice(0,80);
  let street=index.streets.find(item=>String(item.id)===safeStreetId);
  let house=street?(Array.isArray(street.houses)?street.houses:[]).find(item=>String(item.id)===safeHouseId):null;
  if(!street||!house){
    const wantedStreet=normalizeAddressPart(streetText),wantedHouse=normalizeAddressPart(houseText);
    if(!wantedStreet||!wantedHouse) throw Object.assign(new Error("Введи улицу и номер дома."),{status:400});
    const streetTypeWords=new Set(["улица","ул","ул.","проспект","просп","пр","пр-кт","шоссе","ш","переулок","пер","пер.","проезд","бульвар","бул","наб","набережная","площадь","пл","аллея","ал","линия","тупик","тракт","дорога","дор"]);
    const streetCore=value=>normalizeAddressPart(value).split(" ").filter(word=>word&&!streetTypeWords.has(word)).join(" ");
    const wantedCore=streetCore(wantedStreet);
    const streetMatches=index.streets.filter(item=>{
      const name=normalizeAddressPart(item.name);
      const full=normalizeAddressPart(String(item.name||"")+" "+String(item.type||""));
      const reversed=normalizeAddressPart(String(item.type||"")+" "+String(item.name||""));
      return wantedStreet===name||wantedStreet===full||wantedStreet===reversed||(wantedCore&&wantedCore===streetCore(item.name));
    });
    if(streetMatches.length===1) street=streetMatches[0];
    else if(streetMatches.length>1) {
      const typedType=wantedStreet.split(" ").find(word=>streetTypeWords.has(word));
      const typedMatches=typedType?streetMatches.filter(item=>normalizeAddressPart(item.type).split(" ").some(word=>word===typedType)):streetMatches;
      if(typedMatches.length===1) street=typedMatches[0];
    }
    if(!street) throw Object.assign(new Error(streetMatches.length>1?"Уточни тип улицы, чтобы однозначно определить адрес.":"Такую улицу не удалось найти в ГАР Санкт-Петербурга. Проверь написание."),{status:422});
    house=(Array.isArray(street.houses)?street.houses:[]).find(item=>{
      const number=normalizeAddressPart(item.n),label=normalizeAddressPart(item.a);
      const wantedDigits=wantedHouse.replace(/^(?:дом|д)\s*/,"").trim();
      return wantedHouse===number||wantedHouse===label||wantedDigits===number||wantedHouse===normalizeAddressPart("д. "+item.n)||wantedHouse===normalizeAddressPart("дом "+item.n);
    });
    if(!house) throw Object.assign(new Error("Дом не найден на этой улице в ГАР. Проверь номер дома."),{status:422});
    safeStreetId=String(street.id);safeHouseId=String(house.id);
  }
  if(!street||!house) throw Object.assign(new Error("Выбранная улица или дом отсутствует в ГАР."),{status:422});
  const streetLabel=String(street.name||"")+" "+String(street.type||"");
  const houseLabel=String(house.n||house.a||"").trim();
  if(!streetLabel.trim()||!houseLabel) throw Object.assign(new Error("В адресной базе отсутствует полный адрес дома."),{status:422});
  const query=[streetLabel, "дом "+houseLabel, "Санкт-Петербург", "Россия"].join(", ");
  const params=new URLSearchParams({format:"jsonv2",addressdetails:"1",limit:"5",countrycodes:"ru",q:query,viewbox:"29.4,60.2,30.8,59.6",bounded:"1"});
  const response=await fetch("https://nominatim.openstreetmap.org/search?"+params.toString(),{
    headers:{"Accept":"application/json","User-Agent":"BROASTED/1.0","Accept-Language":"ru"}
  });
  if(!response.ok) throw Object.assign(new Error("Не удалось проверить координаты дома. Попробуйте позже или выберите точку на карте."),{status:503});
  const matches=await response.json().catch(()=>[]);
  const normStreet=normalizeAddressPart(street.name);
  const normHouse=normalizeAddressPart(house.n);
  const match=(Array.isArray(matches)?matches:[]).find(item=>{
    const a=item.address||{};
    const road=normalizeAddressPart(a.road||a.pedestrian||a.residential||"");
    const number=normalizeAddressPart(a.house_number||"");
    const city=normalizeAddressPart([a.city,a.town,a.municipality,a.state].filter(Boolean).join(" "));
    const display=normalizeAddressPart(item.display_name||"");
    const streetMatches=road===normStreet||road.includes(normStreet)||normStreet.includes(road);
    const houseMatches=number===normHouse||display.includes(normHouse);
    const cityMatches=city.includes("санкт петербург")||city.includes("spb")||display.includes("санкт петербург");
    const lat=Number(item.lat),lon=Number(item.lon);
    return streetMatches&&houseMatches&&cityMatches&&Number.isFinite(lat)&&Number.isFinite(lon)&&lat>=59.5&&lat<=60.5&&lon>=29&&lon<=31;
  });
  if(!match) throw Object.assign(new Error("Не удалось однозначно подтвердить координаты этого дома. Попробуйте выбрать адрес на карте."),{status:422});
  return {
    street:{id:safeStreetId,name:String(street.name||""),type:String(street.type||"")},
    house:{id:safeHouseId,number:String(house.n||""),label:String(house.a||("д. "+house.n))},
    point:{lat:Number(match.lat),lon:Number(match.lon)},
    matchedAddress:String(match.display_name||query)
  };
}

async function googleDriveInspectGarHeaders(env, folderId) {
  const token = await googleDriveAccessToken(env);
  const listing = await googleDriveListFolder(env, folderId);
  const wanted = new Set(["78_ADDROBJ.FI", "78_HOUSE.FI", "78_APARTMENT.FI", "SOCRBASE.FI"]);
  const targets = listing.files.filter(file => wanted.has(String(file.name || "").toUpperCase()));
  if (!targets.length) throw new Error("В указанной папке не найдены таблицы ADDROBJ, HOUSE и APARTMENT.");
  const samples = [];
  for (const file of targets) {
    const response = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(file.id) + "?alt=media", {
      headers: { Authorization: "Bearer " + token, Range: "bytes=0-4095" }
    });
    if (response.status !== 206) {
      try { await response.body?.cancel(); } catch {}
      throw new Error("Google Drive не вернул частичный ответ для " + file.name + " (HTTP " + response.status + "). Полный файл не скачивался.");
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    while (total < 4096) {
      const {done, value} = await reader.read();
      if (done) break;
      const take = value.subarray(0, Math.min(value.length, 4096 - total));
      chunks.push(take); total += take.length;
      if (take.length < value.length || total >= 4096) { try { await reader.cancel(); } catch {} break; }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const preview = new TextDecoder("utf-8", {fatal:false}).decode(bytes);
    samples.push({
      name: file.name,
      sizeBytes: file.size,
      sampleBytes: total,
      hex: Array.from(bytes.subarray(0, Math.min(64, bytes.length)), b => b.toString(16).padStart(2, "0")).join(" "),
      textPreview: preview.replace(/[^\x20-\x7E\x0A\x0D\x09\u0400-\u04FF]/g, "·").slice(0, 1200)
    });
  }
  return { folderId: String(folderId), inspected: samples.length, samples };
}
async function googleDriveSourceBackup(env) {
  const token = await googleDriveAccessToken(env);
  const branch = "main";
  const commitResponse = await fetch("https://api.github.com/repos/j86dkqg8nm-lab/broasted-miniapp/commits/" + encodeURIComponent(branch), {
    headers: { "Accept": "application/vnd.github+json", "User-Agent": "BROASTED-source-backup" }
  });
  const commitInfo = await commitResponse.json().catch(() => ({}));
  const sourceCommitSha = String(commitInfo.sha || "");
  if (!commitResponse.ok || !/^[a-f0-9]{40}$/i.test(sourceCommitSha)) {
    throw new Error("Не удалось определить актуальную версию исходников на GitHub.");
  }
  // Pin the ZIP to the resolved commit so its contents cannot change mid-backup.
  const archiveUrl = "https://api.github.com/repos/j86dkqg8nm-lab/broasted-miniapp/zipball/" + sourceCommitSha;
  const archiveResponse = await fetch(archiveUrl, {
    headers: { "Accept": "application/vnd.github+json", "User-Agent": "BROASTED-source-backup" }
  });
  if (!archiveResponse.ok) throw new Error("GitHub archive download failed: " + archiveResponse.status);
  const archive = await archiveResponse.arrayBuffer();
  if (!archive.byteLength || archive.byteLength > 20 * 1024 * 1024) throw new Error("Архив исходников пустой или превышает лимит 20 МБ.");
  const archiveBytes = new Uint8Array(archive);
  if (archiveBytes[0] !== 0x50 || archiveBytes[1] !== 0x4b) {
    throw new Error("GitHub вернул файл, который не похож на ZIP-архив исходников.");
  }
  const sourceDigest = await crypto.subtle.digest("SHA-256", archive);
  const sourceSha256 = Array.from(new Uint8Array(sourceDigest), byte => byte.toString(16).padStart(2, "0")).join("");
  const backupTimestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const name = "BROASTED_source_" + backupTimestamp + ".zip";
  const boundary = "broasted_source_" + crypto.randomUUID().replace(/-/g, "");
  const metadata = JSON.stringify({
    name,
    mimeType: "application/zip",
    description: "Исходный код BROASTED. GitHub branch: " + branch + ", commit: " + sourceCommitSha + ". Без секретов и персональных данных покупателей."
  });
  const body = new Blob([
    "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n",
    metadata,
    "\r\n--" + boundary + "\r\nContent-Type: application/zip\r\n\r\n",
    archive,
    "\r\n--" + boundary + "--"
  ]);
  const uploaded = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,webViewLink", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "multipart/related; boundary=" + boundary },
    body
  });
  const result = await uploaded.json().catch(() => ({}));
  if (!uploaded.ok || !result.id) throw new Error("Google Drive upload failed: " + String(result.error?.message || uploaded.status).slice(0, 180));
  const check = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(result.id) + "?fields=id,name,mimeType,size,webViewLink", {
    headers: { Authorization: "Bearer " + token }
  });
  const verified = await check.json().catch(() => ({}));
  if (!check.ok || verified.id !== result.id || verified.name !== name || verified.mimeType !== "application/zip" ||
      Number(verified.size) !== archive.byteLength) {
    throw new Error("Google Drive не подтвердил сохранение ZIP-архива и его размер. ID: " + result.id);
  }
  // Metadata alone does not prove that the uploaded backup can be restored.
  // Download the exact Drive object and compare its SHA-256 with GitHub's ZIP.
  const readback = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(result.id) + "?alt=media", {
    headers: { Authorization: "Bearer " + token }
  });
  if (!readback.ok) throw new Error("Не удалось скачать ZIP-архив обратно для проверки целостности. ID: " + result.id);
  const restored = await readback.arrayBuffer();
  if (restored.byteLength !== archive.byteLength) {
    throw new Error("Размер ZIP-архива после скачивания из Google Drive не совпадает. ID: " + result.id);
  }
  const restoredDigest = await crypto.subtle.digest("SHA-256", restored);
  const restoredSha256 = Array.from(new Uint8Array(restoredDigest), byte => byte.toString(16).padStart(2, "0")).join("");
  if (restoredSha256 !== sourceSha256) {
    throw new Error("Контрольная сумма ZIP-архива Google Drive не совпадает с исходной. ID: " + result.id);
  }
  return { name: verified.name, fileId: verified.id, mimeType: verified.mimeType, sizeBytes: Number(verified.size), sha256: sourceSha256, webViewLink: verified.webViewLink || null, verified: true, readbackVerified: true, sourceBranch: branch, sourceCommitSha };
}

async function googleDriveUploadSaintPetersburgGar(env) {
  const token = await googleDriveAccessToken(env);
  const sourceUrl = "https://its.1c.ru/download/fias/downloadgarapt?id=78";
  const source = await fetch(sourceUrl, { redirect: "follow", headers: { "Accept": "application/zip, application/octet-stream, */*" } });
  if (!source.ok || !source.body) throw new Error("Официальный сервер ФИАС не отдал архив (HTTP " + source.status + ").");
  const contentType = String(source.headers.get("Content-Type") || "").toLowerCase();
  const size = Number(source.headers.get("Content-Length") || 0);
  if (!size || size < 1024 * 1024 || size > 100 * 1024 * 1024) {
    await source.body.cancel().catch(() => {});
    throw new Error("Размер архива ФИАС не подтверждён или выходит за допустимые пределы.");
  }
  if (contentType.includes("text/html") || contentType.includes("application/json")) {
    await source.body.cancel().catch(() => {});
    throw new Error("Вместо ZIP официальный сервер вернул страницу или JSON.");
  }
  const probe = source.clone();
  const probeReader = probe.body.getReader();
  const first = await probeReader.read();
  await probeReader.cancel().catch(() => {});
  if (!first.value || first.value[0] !== 0x50 || first.value[1] !== 0x4b) {
    await source.body.cancel().catch(() => {});
    throw new Error("Загруженный файл не похож на ZIP-архив.");
  }
  const metadata = {
    name: "78apt.zip",
    mimeType: "application/zip",
    description: "Официальный региональный архив ФИАС/ГАР Санкт-Петербурга с помещениями. Источник: its.1c.ru, downloadgarapt?id=78."
  };
  const start = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size,md5Checksum,webViewLink", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": "application/zip",
      "X-Upload-Content-Length": String(size)
    },
    body: JSON.stringify(metadata)
  });
  if (!start.ok) {
    await source.body.cancel().catch(() => {});
    const error = await start.json().catch(() => ({}));
    throw new Error("Google Drive не создал сессию загрузки (" + String(error.error?.message || start.status) + ").");
  }
  const uploadUrl = start.headers.get("Location");
  if (!uploadUrl) {
    await source.body.cancel().catch(() => {});
    throw new Error("Google Drive не вернул адрес resumable-загрузки.");
  }
  const uploaded = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      "Content-Type": "application/zip",
      "Content-Length": String(size),
      "Content-Range": "bytes 0-" + (size - 1) + "/" + size
    },
    body: source.body
  });
  const result = await uploaded.json().catch(() => ({}));
  if (!uploaded.ok || !result.id) {
    throw new Error("Google Drive не завершил загрузку архива (" + String(result.error?.message || uploaded.status) + ").");
  }
  const check = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(result.id) + "?fields=id,name,mimeType,size,md5Checksum,webViewLink", {
    headers: { Authorization: "Bearer " + token }
  });
  const verified = await check.json().catch(() => ({}));
  if (!check.ok || verified.id !== result.id || verified.name !== "78apt.zip" ||
      verified.mimeType !== "application/zip" || Number(verified.size) !== size || !verified.md5Checksum) {
    throw new Error("Файл появился в Google Drive, но проверка размера и контрольной суммы не прошла. ID: " + result.id);
  }
  return {
    name: verified.name,
    fileId: verified.id,
    mimeType: verified.mimeType,
    sizeBytes: Number(verified.size),
    md5Checksum: verified.md5Checksum,
    webViewLink: verified.webViewLink || null,
    sourceUrl,
    verified: true
  };
}

function googleCsvCell(value) { return '"'+String(value??"").replace(/"/g,'""')+'"'; }
function googleParseCsv(input) {
  const rows = []; let row = [], cell = "", quoted = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n") { row.push(cell.replace(/\r$/, "")); if (row.some(v => v !== "")) rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell.replace(/\r$/, "")); if (row.some(v => v !== "")) rows.push(row); }
  return rows;
}
function googleMoscowDate(value) {
  const time = Date.parse(String(value || ""));
  if (!Number.isFinite(time)) return value;
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone:"Europe/Moscow",day:"2-digit",month:"2-digit",year:"numeric",
    hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"
  }).format(new Date(time));
}
function googleDriveSqlIdentifier(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}
function googleDriveSqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  let bytes = null;
  if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
  else if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (bytes) {
    let hex = "";
    for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
    return "X'" + hex + "'";
  }
  return "'" + String(value).replace(/'/g, "''") + "'";
}
async function googleDriveEnsureD1BackupFolder(env, token) {
  const key = "google-drive:d1-backup-folder-id";
  const saved = await env.HISTORY_DB.prepare("SELECT value_json FROM google_drive_oauth WHERE key = ?").bind(key).first();
  let folderId = "";
  try { folderId = String(saved?.value_json ? JSON.parse(saved.value_json) : ""); } catch {}
  if (folderId) {
    const check = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(folderId) + "?fields=id,name,mimeType,trashed", {
      headers: { Authorization: "Bearer " + token }
    });
    const file = await check.json().catch(() => ({}));
    if (check.ok && file.id === folderId && file.mimeType === "application/vnd.google-apps.folder" && !file.trashed) return folderId;
    throw new Error("Папка резервных копий Google Drive недоступна. Проверьте права доступа.");
  }
  const query = new URLSearchParams({
    q: "name = 'Broasted Backups' and mimeType = 'application/vnd.google-apps.folder' and 'root' in parents and trashed = false",
    pageSize: "10",
    fields: "files(id,name,mimeType)"
  });
  const listed = await fetch("https://www.googleapis.com/drive/v3/files?" + query.toString(), {
    headers: { Authorization: "Bearer " + token }
  });
  const listPayload = await listed.json().catch(() => ({}));
  if (!listed.ok) throw new Error("Не удалось найти папку резервных копий Google Drive (" + listed.status + ").");
  folderId = String((listPayload.files || []).find(file => file.mimeType === "application/vnd.google-apps.folder")?.id || "");
  if (!folderId) {
    const created = await fetch("https://www.googleapis.com/drive/v3/files?fields=id,name,mimeType", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Broasted Backups", mimeType: "application/vnd.google-apps.folder" })
    });
    const payload = await created.json().catch(() => ({}));
    if (!created.ok || !payload.id || payload.mimeType !== "application/vnd.google-apps.folder") {
      throw new Error("Не удалось создать папку Broasted Backups в Google Drive (" + String(payload.error?.message || created.status) + ").");
    }
    folderId = String(payload.id);
  }
  await env.HISTORY_DB.prepare("INSERT OR REPLACE INTO google_drive_oauth (key,value_json,expires_at) VALUES (?, ?, NULL)")
    .bind(key, JSON.stringify(folderId)).run();
  return folderId;
}
async function googleDriveBuildD1Sql(env) {
  const schemaResult = await env.HISTORY_DB.prepare(
    "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table','index','trigger','view') ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'trigger' THEN 2 ELSE 3 END, name"
  ).all();
  const schema = schemaResult.results || [];
  const tables = schema.filter(item => item.type === "table" && item.name && !String(item.name).startsWith("sqlite_") &&
    item.name !== "_cf_KV" && !/^CREATE\s+VIRTUAL\s+TABLE/i.test(String(item.sql || "")));
  if (!tables.length) throw new Error("D1 не вернула пользовательские таблицы для резервной копии.");
  const statements = [
    "-- BROASTED D1 backup. Encrypted before upload to Google Drive.",
    "-- Restore only into a separate test database first.",
    "PRAGMA foreign_keys=OFF;",
    "BEGIN TRANSACTION;"
  ];
  for (const table of tables) statements.push(String(table.sql).replace(/;\s*$/, "") + ";");
  let rowCount = 0;
  for (const table of tables) {
    const result = await env.HISTORY_DB.prepare("SELECT * FROM " + googleDriveSqlIdentifier(table.name)).all();
    const rows = result.results || [];
    for (const row of rows) {
      const columns = Object.keys(row);
      if (!columns.length) continue;
      statements.push("INSERT INTO " + googleDriveSqlIdentifier(table.name) + " (" +
        columns.map(googleDriveSqlIdentifier).join(",") + ") VALUES (" +
        columns.map(column => googleDriveSqlLiteral(row[column])).join(",") + ");");
      rowCount++;
    }
  }
  try {
    const sequenceRows = await env.HISTORY_DB.prepare("SELECT name, seq FROM sqlite_sequence").all();
    if ((sequenceRows.results || []).length) {
      statements.push("DELETE FROM sqlite_sequence;");
      for (const row of sequenceRows.results) {
        statements.push("INSERT INTO sqlite_sequence (name, seq) VALUES (" +
          googleDriveSqlLiteral(row.name) + "," + googleDriveSqlLiteral(row.seq) + ");");
      }
    }
  } catch {}
  for (const item of schema.filter(entry => entry.type !== "table" && entry.sql && !/^sqlite_/i.test(String(entry.name || "")))) {
    statements.push(String(item.sql).replace(/;\s*$/, "") + ";");
  }
  statements.push("COMMIT;", "PRAGMA foreign_keys=ON;");
  const sql = statements.join("\n") + "\n";
  const bytes = new TextEncoder().encode(sql);
  if (!bytes.byteLength || bytes.byteLength > 12 * 1024 * 1024) {
    throw new Error("SQL-копия D1 превышает безопасный лимит 12 МБ. Нужен потоковый экспорт.");
  }
  return { sql, tableCount: tables.length, rowCount, sizeBytes: bytes.byteLength };
}
async function googleDriveD1Backup(env) {
  if (!env.HISTORY_DB || !env.PHONE_BOOK || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.BOT_TOKEN) {
    throw new Error("Для резервирования D1 не настроены обязательные подключения.");
  }
  const token = await googleDriveAccessToken(env);
  const snapshot = await googleDriveBuildD1Sql(env);
  if (typeof CompressionStream !== "function") throw new Error("В Worker недоступно gzip-сжатие резервной копии.");
  const compressed = await new Response(new Blob([snapshot.sql]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const keyMaterial = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(
    "BROASTED-D1-BACKUP-V1|" + env.GOOGLE_CLIENT_SECRET + "|" + env.BOT_TOKEN
  ));
  const key = await crypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, ["encrypt"]);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, compressed);
  const header = new TextEncoder().encode("BROASTED-D1-BACKUP-V1\n");
  const encrypted = new Uint8Array(header.byteLength + iv.byteLength + ciphertext.byteLength);
  encrypted.set(header, 0);
  encrypted.set(iv, header.byteLength);
  encrypted.set(new Uint8Array(ciphertext), header.byteLength + iv.byteLength);
  if (encrypted.byteLength > 15 * 1024 * 1024) throw new Error("Зашифрованная резервная копия превышает лимит 15 МБ.");
  const digest = await crypto.subtle.digest("SHA-256", encrypted);
  const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  const folderId = await googleDriveEnsureD1BackupFolder(env, token);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const name = "BROASTED_D1_" + stamp + ".sql.gz.enc";
  const boundary = "broasted_d1_" + crypto.randomUUID().replace(/-/g, "");
  const metadata = JSON.stringify({
    name,
    mimeType: "application/octet-stream",
    parents: [folderId],
    description: "Encrypted full D1 snapshot. Tables: " + snapshot.tableCount + "; rows: " + snapshot.rowCount + "; SHA-256: " + sha256
  });
  const body = new Blob([
    "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n",
    metadata,
    "\r\n--" + boundary + "\r\nContent-Type: application/octet-stream\r\n\r\n",
    encrypted,
    "\r\n--" + boundary + "--"
  ]);
  const uploaded = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,webViewLink", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "multipart/related; boundary=" + boundary },
    body
  });
  const uploadResult = await uploaded.json().catch(() => ({}));
  if (!uploaded.ok || !uploadResult.id) throw new Error("Загрузка D1-копии на Google Drive не удалась (" + String(uploadResult.error?.message || uploaded.status).slice(0, 180) + ").");
  const readback = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(uploadResult.id) + "?alt=media", {
    headers: { Authorization: "Bearer " + token }
  });
  if (!readback.ok) throw new Error("Google Drive не позволил проверить загруженную D1-копию (" + readback.status + ").");
  const downloaded = await readback.arrayBuffer();
  if (downloaded.byteLength !== encrypted.byteLength) throw new Error("Размер D1-копии после загрузки не совпадает.");
  const downloadedDigest = await crypto.subtle.digest("SHA-256", downloaded);
  const downloadedSha256 = Array.from(new Uint8Array(downloadedDigest), byte => byte.toString(16).padStart(2, "0")).join("");
  if (downloadedSha256 !== sha256) throw new Error("Контрольная сумма D1-копии после загрузки не совпадает.");
  const retentionQuery = new URLSearchParams({
    q: "'" + folderId + "' in parents and trashed = false and name contains 'BROASTED_D1_'",
    pageSize: "100",
    orderBy: "createdTime desc",
    fields: "files(id,name,createdTime)"
  });
  const retentionResponse = await fetch("https://www.googleapis.com/drive/v3/files?" + retentionQuery.toString(), {
    headers: { Authorization: "Bearer " + token }
  });
  const retentionPayload = await retentionResponse.json().catch(() => ({}));
  const oldFiles = retentionResponse.ok ? (retentionPayload.files || []).filter(file => String(file.name || "").startsWith("BROASTED_D1_"))
    .sort((a, b) => String(b.createdTime || "").localeCompare(String(a.createdTime || ""))) : [];
  const cleanupErrors = retentionResponse.ok ? [] : ["Не удалось получить список старых копий; удаление пропущено."];
  for (const old of oldFiles.slice(30)) {
    const deleted = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(old.id), {
      method: "DELETE", headers: { Authorization: "Bearer " + token }
    });
    if (!deleted.ok) cleanupErrors.push(String(old.name || old.id));
  }
  const result = {
    name, fileId: String(uploadResult.id), sizeBytes: encrypted.byteLength, sha256,
    tableCount: snapshot.tableCount, rowCount: snapshot.rowCount, verified: true,
    retentionCount: Math.min(oldFiles.length, 30), cleanupErrors
  };
  await env.PHONE_BOOK.put("google-drive:d1-backup-last-success", JSON.stringify({
    at: new Date().toISOString(), name, fileId: result.fileId, sizeBytes: result.sizeBytes,
    sha256, tableCount: result.tableCount, rowCount: result.rowCount, verified: true
  }), { expirationTtl: 60 * 60 * 24 * 90 });
  return result;
}
function googleDriveSplitSqlList(value) {
  const parts = [];
  let part = "", quote = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i], next = value[i + 1];
    if (quote) {
      part += ch;
      if (ch === quote) {
        if (next === quote) { part += next; i++; }
        else quote = "";
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; part += ch; continue; }
    if (ch === "[") { quote = "]"; part += ch; continue; }
    if (ch === ",") { parts.push(part.trim()); part = ""; continue; }
    part += ch;
  }
  if (part.trim()) parts.push(part.trim());
  return parts;
}
function googleDriveParseSqlLiteral(value) {
  const literal = value.trim();
  if (/^NULL$/i.test(literal)) return null;
  const blob = literal.match(/^X'([0-9a-f]*)'$/i);
  if (blob) {
    if (blob[1].length % 2) throw new Error("Некорректный BLOB в SQL-копии.");
    const bytes = new Uint8Array(blob[1].length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(blob[1].slice(i * 2, i * 2 + 2), 16);
    return bytes;
  }
  if (literal.startsWith("'") && literal.endsWith("'")) return literal.slice(1, -1).replace(/''/g, "'");
  if (/^[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?$/.test(literal)) {
    const number = Number(literal);
    if (!Number.isFinite(number)) throw new Error("Некорректное число в SQL-копии.");
    return number;
  }
  throw new Error("Неподдерживаемое значение в SQL-копии.");
}
function googleDriveRestorePreparedStatement(db, statement) {
  const insert = statement.match(/^INSERT INTO ("(?:""|[^"])+") \\(([\\s\\S]*)\\) VALUES \\(([\\s\\S]*)\\)$/i);
  if (!insert) return db.prepare(statement);
  const unquote = value => {
    const token = value.trim();
    if (!token.startsWith('"') || !token.endsWith('"')) throw new Error("Некорректное имя столбца в SQL-копии.");
    return token.slice(1, -1).replace(/""/g, '"');
  };
  const table = unquote(insert[1]);
  const columns = googleDriveSplitSqlList(insert[2]).map(unquote);
  const values = googleDriveSplitSqlList(insert[3]).map(googleDriveParseSqlLiteral);
  if (!columns.length || columns.length !== values.length || columns.length > 100) throw new Error("Число значений в SQL-копии не совпадает с числом столбцов.");
  const sql = "INSERT INTO " + googleDriveSqlIdentifier(table) + " (" + columns.map(googleDriveSqlIdentifier).join(",") + ") VALUES (" + columns.map(() => "?").join(",") + ")";
  return db.prepare(sql).bind(...values);
}
function googleDriveSplitSqlStatements(sql) {
  const statements = [];
  let statement = "", quote = "", lineComment = false, blockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i], next = sql[i + 1];
    if (lineComment) { if (ch === "\n") { lineComment = false; statement += "\n"; } continue; }
    if (blockComment) { if (ch === "*" && next === "/") { blockComment = false; i++; } continue; }
    if (quote) {
      statement += ch;
      if (ch === quote) {
        if (next === quote) { statement += next; i++; }
        else quote = "";
      }
      continue;
    }
    if (ch === "-" && next === "-") { lineComment = true; i++; continue; }
    if (ch === "/" && next === "*") { blockComment = true; i++; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; statement += ch; continue; }
    if (ch === "[") { quote = "]"; statement += ch; continue; }
    if (ch === ";") { if (statement.trim()) statements.push(statement.trim()); statement = ""; continue; }
    statement += ch;
  }
  if (statement.trim()) statements.push(statement.trim());
  return statements;
}
async function googleDriveD1RestoreDrill(env) {
  if (!env.RESTORE_DRILL_DB) throw new Error("Изолированная тестовая D1 не привязана.");
  const marker = "BROASTED-D1-BACKUP-V1\n";
  const token = await googleDriveAccessToken(env);
  const last = await env.PHONE_BOOK.get("google-drive:d1-backup-last-success", "json");
  if (!last?.fileId || !last?.sha256 || !last?.verified) throw new Error("Нет подтверждённой копии для восстановления.");
  const response = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(last.fileId) + "?alt=media", {
    headers: { Authorization: "Bearer " + token }
  });
  if (!response.ok) throw new Error("Не удалось скачать копию с Google Drive (" + response.status + ").");
  const encrypted = new Uint8Array(await response.arrayBuffer());
  const digest = await crypto.subtle.digest("SHA-256", encrypted);
  const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  if (sha256 !== last.sha256) throw new Error("SHA-256 скачанной копии не совпадает с реестром.");
  const header = new TextEncoder().encode(marker);
  if (encrypted.byteLength <= header.byteLength + 28 || !header.every((value, index) => encrypted[index] === value)) {
    throw new Error("Формат зашифрованной копии не распознан.");
  }
  const iv = encrypted.slice(header.byteLength, header.byteLength + 12);
  const ciphertext = encrypted.slice(header.byteLength + 12);
  const keyMaterial = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(
    "BROASTED-D1-BACKUP-V1|" + env.GOOGLE_CLIENT_SECRET + "|" + env.BOT_TOKEN
  ));
  const key = await crypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, ["decrypt"]);
  const compressed = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
  const sql = await new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  if (!sql.includes("-- BROASTED D1 backup.") || !sql.includes("PRAGMA foreign_keys=OFF;") || !sql.includes("COMMIT;")) {
    throw new Error("SQL-дамп не прошёл структурную проверку.");
  }
  const statements = googleDriveSplitSqlStatements(sql).filter(statement =>
    !/^BEGIN TRANSACTION$/i.test(statement) && !/^COMMIT$/i.test(statement) && !/^PRAGMA foreign_keys=/i.test(statement) && !/^PRAGMA defer_foreign_keys=/i.test(statement)
  );
  statements.unshift("PRAGMA defer_foreign_keys=ON");
  if (!statements.length) throw new Error("SQL-дамп не содержит команд восстановления.");
  await env.RESTORE_DRILL_DB.batch(statements.map(statement => googleDriveRestorePreparedStatement(env.RESTORE_DRILL_DB, statement)));
  const tablesResult = await env.RESTORE_DRILL_DB.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name <> '_cf_KV' ORDER BY name"
  ).all();
  const tables = (tablesResult.results || []).map(row => String(row.name));
  let rowCount = 0;
  const counts = {};
  for (const table of tables) {
    const row = await env.RESTORE_DRILL_DB.prepare("SELECT COUNT(*) AS n FROM " + googleDriveSqlIdentifier(table)).first();
    counts[table] = Number(row?.n || 0);
    rowCount += counts[table];
  }
  const integrity = await env.RESTORE_DRILL_DB.prepare("PRAGMA integrity_check").all();
  const integrityOk = (integrity.results || []).length === 1 && String(integrity.results[0].integrity_check || "").toLowerCase() === "ok";
  const foreignKeys = await env.RESTORE_DRILL_DB.prepare("PRAGMA foreign_key_check").all();
  const foreignKeyErrors = (foreignKeys.results || []).length;
  const verified = integrityOk && foreignKeyErrors === 0 && tables.length === Number(last.tableCount) && rowCount === Number(last.rowCount);
  if (!verified) throw new Error("Восстановление завершилось, но проверки не совпали: tables=" + tables.length + ", rows=" + rowCount + ", integrity=" + integrityOk + ", foreignKeyErrors=" + foreignKeyErrors + ".");
  return { verified: true, sourceFile: last.name, sha256, tableCount: tables.length, rowCount, integrity: "ok", foreignKeyErrors, counts };
}
async function googleDriveNotifyD1BackupFailure(env, error) {
  const day = new Date().toISOString().slice(0, 10);
  const notifiedKey = "google-drive:d1-backup-error-notified";
  if (await env.PHONE_BOOK.get(notifiedKey) === day) return;
  const message = "⚠️ BROASTED: не удалось создать резервную копию D1 в Google Drive.\n" +
    String(error?.message || error).slice(0, 300) + "\nПроверьте подключение Google Drive и журнал Worker.";
  try {
    const recipients = await getAdminChatIds(env);
    for (const chatId of recipients) await telegramCall(env, "sendMessage", { chat_id: chatId, text: message, disable_web_page_preview: true });
    if (recipients.length) await env.PHONE_BOOK.put(notifiedKey, day, { expirationTtl: 3 * 86400 });
  } catch (notifyError) {
    console.error("BROASTED D1 backup failure notification failed:", String(notifyError?.message || notifyError).slice(0, 160));
  }
}

async function googleDriveArchiveOrders(env, extraOrders = []) {
  const token = await googleDriveAccessToken(env);
  // Archive file IDs live in D1, not KV: KV has a strict daily write quota.
  // Read legacy KV values once as a migration fallback, then persist them in D1.
  const getDriveArchiveMeta = async key => {
    if (env.HISTORY_DB) {
      const row = await env.HISTORY_DB.prepare("SELECT value_json FROM google_drive_oauth WHERE key = ?").bind(key).first();
      if (row?.value_json) {
        try { return JSON.parse(row.value_json); } catch {}
      }
    }
    if (env.PHONE_BOOK) {
      const legacy = await env.PHONE_BOOK.get(key);
      if (legacy !== null && legacy !== undefined) {
        if (env.HISTORY_DB) {
          await env.HISTORY_DB.prepare("INSERT OR REPLACE INTO google_drive_oauth (key,value_json,expires_at) VALUES (?, ?, NULL)")
            .bind(key, JSON.stringify(legacy)).run();
        }
        return legacy;
      }
    }
    return null;
  };
  const putDriveArchiveMeta = async (key, value) => {
    if (!env.HISTORY_DB) throw new Error("D1 недоступна для сохранения метаданных Google Drive.");
    await env.HISTORY_DB.prepare("INSERT OR REPLACE INTO google_drive_oauth (key,value_json,expires_at) VALUES (?, ?, NULL)")
      .bind(key, JSON.stringify(String(value))).run();
  };
  const columns = ["Номер заказа","Дата и время","Статус заказа","Способ получения","Время получения","Артикул товара","Наименование товара","Количество","Цена за единицу, ₽","Сумма позиции, ₽","Итого по заказу, ₽","Способ оплаты","Статус оплаты","Телефон покупателя","Имя покупателя","Telegram ID"];
  const header = columns.map(googleCsvCell).join(",");
  let d1Rows = [];
  try {
    if (env.HISTORY_DB) {
      const rows = await env.HISTORY_DB.prepare("SELECT order_json FROM orders ORDER BY created_at ASC LIMIT 5000").all();
      d1Rows = rows.results || [];
    }
  } catch (error) {
    console.warn("BROASTED archive D1 read failed; checking KV fallback queue:", String(error?.name || "D1Error"));
  }
  const candidates = d1Rows.map(row => { try { return JSON.parse(row.order_json || "{}"); } catch { return null; } }).filter(order => order && ["completed","cancelled"].includes(order.status));
  try {
    const listed = await env.PHONE_BOOK.list({ prefix: "order-fallback:", limit: 1000 });
    for (const entry of listed.keys || []) {
      const fallback = await env.PHONE_BOOK.get(entry.name, "json");
      if (fallback && ["completed","cancelled"].includes(fallback.status)) candidates.push(fallback);
    }
  } catch (error) {
    console.warn("BROASTED archive fallback queue lookup failed:", String(error?.name || "KVError"));
  }
  for (const order of extraOrders || []) if (order && ["completed","cancelled"].includes(order.status)) candidates.push(order);
  const unique = new Map();
  for (const order of candidates) if (order.orderId) unique.set(String(order.orderId), order);
  const orders = [...unique.values()];

  const csvIdKey = "google-drive:archive-csv-file-id";
  let csvFileId = await getDriveArchiveMeta(csvIdKey);
  let csvText = "";
  if (csvFileId) {
    const response = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(csvFileId) + "?alt=media", { headers: { Authorization: "Bearer " + token } });
    if (!response.ok) throw new Error("Не удалось прочитать CSV-архив (" + response.status + ").");
    csvText = await response.text();
  } else {
    // Migrate the existing Excel archive into a persistent CSV master on Google Drive.
    const oldXlsxId = await getDriveArchiveMeta("google-drive:xlsx-file-id");
    if (oldXlsxId) {
      const oldFile = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(oldXlsxId) + "?alt=media", { headers: { Authorization: "Bearer " + token } });
      if (!oldFile.ok) throw new Error("Не удалось прочитать прежний Excel-архив (" + oldFile.status + ").");
      const boundary = "broasted_migrate_" + crypto.randomUUID().replace(/-/g, "");
      const metadata = JSON.stringify({ name: "BROASTED_orders_migration", mimeType: "application/vnd.google-apps.spreadsheet" });
      const bytes = await oldFile.arrayBuffer();
      const body = new Blob(["--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + metadata + "\r\n--" + boundary + "\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n", bytes, "\r\n--" + boundary + "--"]);
      const importedResponse = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "multipart/related; boundary=" + boundary }, body });
      const imported = await importedResponse.json().catch(() => ({}));
      if (!importedResponse.ok || !imported.id) throw new Error("Не удалось перенести старый Excel в архив (" + String(imported.error?.message || importedResponse.status) + ").");
      try {
        const exported = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(imported.id) + "/export?mimeType=text/csv", { headers: { Authorization: "Bearer " + token } });
        if (!exported.ok) throw new Error("Не удалось прочитать старые строки Excel (" + exported.status + ").");
        csvText = await exported.text();
      } finally {
        await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(imported.id), { method: "DELETE", headers: { Authorization: "Bearer " + token } }).catch(() => {});
      }
    } else {
      csvText = "\uFEFF" + header + "\r\n";
    }
  }

  if (!csvText.trim()) csvText = "\uFEFF" + header + "\r\n";
  const parsedMaster = googleParseCsv(csvText.replace(/^\uFEFF/, ""));
  // The persistent Google Drive archive is the customer's long-term order history.
  // Keep customer identity here even though operational D1 records have a shorter
  // retention window. Restore missing fields on previously archived rows whenever
  // the full order record is still available in D1/KV.
  let csvChanged = false;
  const customerByOrderId = new Map(orders.map(order => [String(order.orderId), order]));
  for (let i = 1; i < parsedMaster.length; i++) {
    const row = parsedMaster[i];
    while (row.length < 16) row.push("");
    const source = customerByOrderId.get(String(row[0] || ""));
    if (source) {
      const identity = [String(source.phone || ""), String(source.customer || ""), String(source.telegramId || "")];
      for (let offset = 0; offset < identity.length; offset++) {
        const index = 13 + offset;
        if (!row[index] && identity[offset]) { row[index] = identity[offset]; csvChanged = true; }
      }
    }
  }
  for (let i = 1; i < parsedMaster.length; i++) {
    if (parsedMaster[i].length > 1) {
      const localDate = googleMoscowDate(parsedMaster[i][1]);
      if (localDate !== parsedMaster[i][1]) { parsedMaster[i][1] = localDate; csvChanged = true; }
    }
  }
  if (csvChanged) csvText = "\uFEFF" + parsedMaster.map(row => row.map(googleCsvCell).join(",")).join("\r\n") + "\r\n";
  const archivedIds = new Set(parsedMaster.slice(1).map(row => String(row[0] || "")).filter(Boolean));
  const newOrders = orders.filter(order => !archivedIds.has(String(order.orderId)));
  const newLines = [];
  for (const order of newOrders) for (const item of Array.isArray(order.items) ? order.items : []) newLines.push([
    order.orderId, googleMoscowDate(order.createdAt), order.status, order.mode, order.pickupTime, item.id, item.name, item.qty, item.price,
    (Number(item.qty) || 0) * (Number(item.price) || 0), order.total, order.paymentMode, order.paymentStatus,
    String(order.phone || ""), String(order.customer || ""), String(order.telegramId || "")
  ].map(googleCsvCell).join(","));
  if (newLines.length) csvText = csvText.replace(/\s*$/, "") + "\r\n" + newLines.join("\r\n") + "\r\n";

  if (!csvFileId) {
    const boundary = "broasted_csv_" + crypto.randomUUID().replace(/-/g, "");
    const metadata = JSON.stringify({ name: "BROASTED_orders_archive.csv", mimeType: "text/csv" });
    const body = new Blob(["--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + metadata + "\r\n--" + boundary + "\r\nContent-Type: text/csv; charset=UTF-8\r\n\r\n", csvText, "\r\n--" + boundary + "--"]);
    const created = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "multipart/related; boundary=" + boundary }, body });
    const result = await created.json().catch(() => ({}));
    if (!created.ok || !result.id) throw new Error("Не удалось создать постоянный CSV-архив (" + String(result.error?.message || created.status) + ").");
    csvFileId = result.id;
    await putDriveArchiveMeta(csvIdKey, csvFileId);
  } else if (newLines.length || csvChanged) {
    const boundary = "broasted_csv_update_" + crypto.randomUUID().replace(/-/g, "");
    const metadata = JSON.stringify({ name: "BROASTED_orders_archive.csv", mimeType: "text/csv" });
    const body = new Blob(["--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + metadata + "\r\n--" + boundary + "\r\nContent-Type: text/csv; charset=UTF-8\r\n\r\n", csvText, "\r\n--" + boundary + "--"]);
    const saved = await fetch("https://www.googleapis.com/upload/drive/v3/files/" + encodeURIComponent(csvFileId) + "?uploadType=multipart&fields=id", { method: "PATCH", headers: { Authorization: "Bearer " + token, "Content-Type": "multipart/related; boundary=" + boundary }, body });
    const result = await saved.json().catch(() => ({}));
    if (!saved.ok || !result.id) throw new Error("Не удалось обновить постоянный CSV-архив (" + String(result.error?.message || saved.status) + ").");
  }

  // Create a single Excel workbook with three searchable sheets.
  const rows = googleParseCsv(csvText.replace(/^\uFEFF/, "")).slice(1).map(row => { while (row.length < 16) row.push(""); return row; });
  const ordersById = new Map(), customers = new Map();
  const positions = [["Номер заказа","Телефон покупателя","Дата и время","Товар","Артикул","Количество","Цена за единицу, ₽","Сумма позиции, ₽"]];
  for (const r of rows) {
    const [id, date, status, mode, pickup, itemId, itemName, qty, price, lineTotal, total, payMode, payStatus, phone, name, telegramId] = r;
    if (!id) continue;
    if (!ordersById.has(id)) ordersById.set(id, [id,date,phone,name,telegramId,status,mode,pickup,Number(total)||0,payMode,payStatus]);
    const key = String(phone || "").replace(/\D/g, "");
    if (key) {
      const c = customers.get(key) || {phone,name,telegramId,ids:new Set(),spent:0,last:date};
      c.phone = phone || c.phone; c.name = name || c.name; c.telegramId = telegramId || c.telegramId;
      c.ids.add(id); c.spent += Number(lineTotal)||0; if (date > c.last) c.last = date; customers.set(key,c);
    }
    if (itemName) positions.push([id,phone,date,itemName,itemId,Number(qty)||0,Number(price)||0,Number(lineTotal)||0]);
  }
  const customerRows = [["Телефон","Имя покупателя","Telegram ID","Количество заказов","Всего потрачено, ₽","Последний заказ"]];
  for (const c of customers.values()) customerRows.push([c.phone,c.name,c.telegramId,c.ids.size,c.spent,c.last]);
  const orderRows = [["Номер заказа","Дата и время","Телефон покупателя","Имя покупателя","Telegram ID","Статус","Способ получения","Время получения","Сумма заказа, ₽","Способ оплаты","Статус оплаты"], ...ordersById.values()];
  const createdResponse = await fetch("https://sheets.googleapis.com/v4/spreadsheets", {
    method:"POST", headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
    body:JSON.stringify({properties:{title:"BROASTED_orders_export"},sheets:[
      {properties:{title:"Покупатели",gridProperties:{frozenRowCount:1}}},
      {properties:{title:"Заказы",gridProperties:{frozenRowCount:1}}},
      {properties:{title:"Позиции заказов",gridProperties:{frozenRowCount:1}}}
    ]})
  });
  const sheet = await createdResponse.json().catch(()=>({}));
  if (!createdResponse.ok || !sheet.spreadsheetId) throw new Error("Не удалось создать листы Excel ("+createdResponse.status+"): "+String(sheet.error?.message||sheet.error?.status||"нет подробностей").slice(0,300));
  try {
    const valuesResponse = await fetch("https://sheets.googleapis.com/v4/spreadsheets/"+encodeURIComponent(sheet.spreadsheetId)+"/values:batchUpdate", {
      method:"POST", headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
      body:JSON.stringify({valueInputOption:"RAW",data:[
        {range:"'Покупатели'!A1",values:customerRows},
        {range:"'Заказы'!A1",values:orderRows},
        {range:"'Позиции заказов'!A1",values:positions}
      ]})
    });
    if (!valuesResponse.ok) { const details=await valuesResponse.json().catch(()=>({})); throw new Error("Не удалось заполнить листы Excel ("+valuesResponse.status+"): "+String(details.error?.message||"нет подробностей").slice(0,300)); }
    const xlsx = await fetch("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(sheet.spreadsheetId)+"/export?mimeType=application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",{headers:{Authorization:"Bearer "+token}});
    if (!xlsx.ok) throw new Error("Не удалось сформировать Excel ("+xlsx.status+").");
    const boundary = "broasted_xlsx_"+crypto.randomUUID().replace(/-/g,"");
    const metadata = JSON.stringify({name:"BROASTED_orders.xlsx",mimeType:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"});
    const body = new Blob(["--"+boundary+"\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"+metadata+"\r\n--"+boundary+"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n",await xlsx.arrayBuffer(),"\r\n--"+boundary+"--"]);
    const fileId = await getDriveArchiveMeta("google-drive:xlsx-file-id");
    const endpoint = fileId ? "https://www.googleapis.com/upload/drive/v3/files/"+encodeURIComponent(fileId)+"?uploadType=multipart&fields=id" : "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id";
    const saved = await fetch(endpoint,{method:fileId?"PATCH":"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"multipart/related; boundary="+boundary},body});
    const result = await saved.json().catch(()=>({}));
    if (!saved.ok || !result.id) throw new Error("Не удалось сохранить Excel ("+String(result.error?.message||saved.status)+").");
    await putDriveArchiveMeta("google-drive:xlsx-file-id",result.id);
    return {fileId:result.id,orders:ordersById.size,rows:rows.length,confirmedOrderIds:[...new Set([...archivedIds,...newOrders.map(o=>String(o.orderId))])],archivedOrders:orders};
  } finally {
    await fetch("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(sheet.spreadsheetId),{method:"DELETE",headers:{Authorization:"Bearer "+token}}).catch(()=>{});
  }
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"]/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"
  }[ch]));
}


function deliveryPointInRing(point, ring) {
  const x = point[0], y = point[1];
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = Number(ring[i]?.[0]), yi = Number(ring[i]?.[1]);
    const xj = Number(ring[j]?.[0]), yj = Number(ring[j]?.[1]);
    if (![xi, yi, xj, yj].every(Number.isFinite)) continue;
    const cross = (x - xi) * (yj - yi) - (y - yi) * (xj - xi);
    if (Math.abs(cross) < 1e-10 &&
        x >= Math.min(xi, xj) - 1e-10 && x <= Math.max(xi, xj) + 1e-10 &&
        y >= Math.min(yi, yj) - 1e-10 && y <= Math.max(yi, yj) + 1e-10) return true;
    if (((yi > y) !== (yj > y)) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function deliveryPointInPolygon(point, rings) {
  if (!Array.isArray(rings) || !rings.length || !deliveryPointInRing(point, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) if (deliveryPointInRing(point, rings[i])) return false;
  return true;
}
function isValidDeliveryGeometry(geometry) {
  if (!geometry || !["Polygon", "MultiPolygon"].includes(geometry.type) || !Array.isArray(geometry.coordinates)) return false;
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  if (!polygons.length || polygons.length > 50) return false;
  let totalPositions = 0;
  for (const polygon of polygons) {
    if (!Array.isArray(polygon) || !polygon.length || polygon.length > 100) return false;
    for (const ring of polygon) {
      if (!Array.isArray(ring) || ring.length < 4) return false;
      totalPositions += ring.length;
      if (totalPositions > 5000) return false;
      for (const position of ring) {
        if (!Array.isArray(position) || position.length < 2) return false;
        const lon = Number(position[0]), lat = Number(position[1]);
        if (!Number.isFinite(lon) || !Number.isFinite(lat) || lon < -180 || lon > 180 || lat < -90 || lat > 90) return false;
      }
      const first = ring[0], last = ring[ring.length - 1];
      if (Math.abs(Number(first[0]) - Number(last[0])) > 1e-9 ||
          Math.abs(Number(first[1]) - Number(last[1])) > 1e-9) return false;
    }
  }
  return true;
}
function deliveryPointInGeometry(point, geometry) {
  if (!geometry || !Array.isArray(geometry.coordinates)) return false;
  if (geometry.type === "Polygon") return deliveryPointInPolygon(point, geometry.coordinates);
  if (geometry.type === "MultiPolygon") return geometry.coordinates.some(poly => deliveryPointInPolygon(point, poly));
  return false;
}

async function hmac(keyBytes, message) {
  const key = await crypto.subtle.importKey(
    "raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

function hex(bytes) {
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(left, right) {
  const a = new TextEncoder().encode(String(left || ""));
  const b = new TextEncoder().encode(String(right || ""));
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

async function createDeliveryProof(env, userId, street, house, lat, lon) {
  const latitude = Number(lat), longitude = Number(lon);
  const normalizedStreet = String(street || "").trim();
  const normalizedHouse = String(house || "").trim();
  if (!env?.BOT_TOKEN || !userId || !normalizedStreet || !normalizedHouse ||
      !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new Error("Cannot create delivery address proof");
  }
  const payload = {
    v: 1, uid: String(userId), street: normalizedStreet, house: normalizedHouse,
    lat: latitude, lon: longitude, exp: Math.floor(Date.now() / 1000) + 600
  };
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary);
  const secret = await hmac(new TextEncoder().encode("BROASTED_DELIVERY_ADDRESS_PROOF_V1"), env.BOT_TOKEN);
  const signature = hex(await hmac(secret, encoded));
  return encoded + "." + signature;
}

async function verifyDeliveryProof(env, proof, userId, street, house, lat, lon) {
  try {
    if (!env?.BOT_TOKEN || !userId || typeof proof !== "string") return false;
    const parts = proof.split(".");
    if (parts.length !== 2 || !/^[a-f0-9]{64}$/i.test(parts[1])) return false;
    const secret = await hmac(new TextEncoder().encode("BROASTED_DELIVERY_ADDRESS_PROOF_V1"), env.BOT_TOKEN);
    const expected = hex(await hmac(secret, parts[0]));
    if (!constantTimeEqual(expected, parts[1])) return false;
    const binary = atob(parts[0]);
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    const now = Math.floor(Date.now() / 1000);
    return payload?.v === 1 &&
      String(payload.uid) === String(userId) &&
      String(payload.street) === String(street || "").trim() &&
      String(payload.house) === String(house || "").trim() &&
      Number.isFinite(Number(payload.lat)) && Number.isFinite(Number(payload.lon)) &&
      Math.abs(Number(payload.lat) - Number(lat)) <= 1e-7 &&
      Math.abs(Number(payload.lon) - Number(lon)) <= 1e-7 &&
      Number(payload.exp) >= now && Number(payload.exp) <= now + 660;
  } catch {
    return false;
  }
}

function hasBotBearer(request, env) {
  return Boolean(env.BOT_TOKEN) &&
    constantTimeEqual(request.headers.get("Authorization") || "", "Bearer " + env.BOT_TOKEN);
}


async function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash) return null;
  params.delete("hash");
  const authDate = Number(params.get("auth_date") || 0);
  const now = Math.floor(Date.now() / 1000);
  if (!authDate || authDate > now + 60 || now - authDate > 86400) return null;

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => key + "=" + value)
    .join("\n");

  const secretKey = await hmac(new TextEncoder().encode("WebAppData"), botToken);
  const calculatedHash = hex(await hmac(secretKey, dataCheckString));
  if (calculatedHash.length !== receivedHash.length) return null;
  let diff = 0;
  for (let i = 0; i < calculatedHash.length; i++) {
    diff |= calculatedHash.charCodeAt(i) ^ receivedHash.charCodeAt(i);
  }
  if (diff !== 0) return null;

  try {
    return JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
}

async function telegramCall(env, method, payload) {
  // D1 is the single source of truth for notification mutes; legacy KV mute keys are ignored.
  if (payload?.chat_id && env.HISTORY_DB &&
      ["sendMessage", "sendPhoto", "sendDocument", "sendVideo", "sendAudio", "sendAnimation", "sendMediaGroup", "sendLocation", "sendVenue", "sendContact", "sendSticker", "sendPoll", "sendDice", "sendVoice"].includes(method)) {
    const recipient = String(payload.chat_id);
    try {
      const muted = await env.HISTORY_DB.prepare("SELECT telegram_id FROM admin_notification_mutes WHERE telegram_id = ?").bind(recipient).first();
      if (muted) return null;
    } catch (error) {
      console.warn("BROASTED notification mute lookup failed open:", String(error?.message || error).slice(0, 120));
    }
  }
  const response = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    const description = String(result.description || "Telegram API request failed").slice(0, 240);
    throw new Error("Telegram API " + response.status + ": " + description);
  }
  return result.result;
}


const TEMPORARY_DATA_RETENTION_SECONDS = 3 * 24 * 60 * 60;
const ORDER_CLEANUP_BATCH_SIZE = 100;
const CUSTOMER_ORDER_INDEX_LIMIT = 100000;

async function getCustomerData(env, userId) {
  const id = String(userId);
  let contact = null;
  let profile = null;
  if (env.HISTORY_DB) {
    const row = await env.HISTORY_DB.prepare(
      "SELECT contact_json, profile_json, deleted_at, phone_expires_at, " +
      "EXISTS(SELECT 1 FROM orders WHERE orders.telegram_id = customer_profiles.telegram_id AND orders.status NOT IN ('completed', 'cancelled')) AS has_unfinished_order " +
      "FROM customer_profiles WHERE telegram_id = ?"
    ).bind(id).first();
    // A tombstone prevents old KV copies from resurrecting a deliberately deleted profile.
    if (row?.deleted_at) {
      // Remove legacy deletion markers physically; do not retain a tombstone or user identifier.
      await env.HISTORY_DB.prepare("DELETE FROM customer_profiles WHERE telegram_id = ? AND deleted_at IS NOT NULL").bind(id).run();
      for (const key of ["telegram:" + id, "customer:profile:" + id, "customer:orders:" + id]) {
        try { await env.PHONE_BOOK.delete(key); } catch {}
      }
      return { contact: null, profile: null };
    }
    try { profile = row?.profile_json ? JSON.parse(row.profile_json) : null; } catch {}
    if (row?.phone_expires_at && Date.parse(row.phone_expires_at) <= Date.now() && !row.has_unfinished_order) {
      // Expired personal data is purged immediately unless an order is still being fulfilled.
      await purgeCustomerPersonalData(env, id, new Date().toISOString());
      return { contact: null, profile: null };
    }
    try { contact = row?.contact_json ? JSON.parse(row.contact_json) : null; } catch {}
    // Legacy KV fallback is only used for users not yet migrated into D1.
    if (!row) {
      try { contact = await env.PHONE_BOOK.get("telegram:" + id, "json"); } catch {}
      try { profile = await env.PHONE_BOOK.get("customer:profile:" + id, "json"); } catch {}
    }
  } else {
    try { contact = await env.PHONE_BOOK.get("telegram:" + id, "json"); } catch {}
    try { profile = await env.PHONE_BOOK.get("customer:profile:" + id, "json"); } catch {}
  }
  return { contact, profile };
}

async function saveCustomerData(env, userId, contact, profile) {
  const id = String(userId);
  const now = new Date().toISOString();
  if (env.HISTORY_DB) {
    const phone = String(contact?.phone || (profile?.phoneVerified ? profile.phone : "") || "");
    const digits = normalizeAdminPhone(phone);
    let privileged = id === String(env.ADMIN_CHAT_ID || "");
    
    const contactToStore = contact ? { ...contact } : (phone && profile?.phoneVerified ? {
      telegramId: id, phone, verified: true, verifiedAt: now, permanent: false
    } : null);
    const profileToStore = profile ? { ...profile } : null;
    // Keep the phone in one verified-contact record, not duplicated in the profile JSON.
    if (profileToStore) delete profileToStore.phone;
    const existingRetention = await env.HISTORY_DB.prepare(
      "SELECT created_at, contact_json FROM customer_profiles WHERE telegram_id = ?"
    ).bind(id).first();
    let previousVerifiedAt = "";
    try {
      const previousContact = existingRetention?.contact_json ? JSON.parse(existingRetention.contact_json) : null;
      previousVerifiedAt = previousContact?.verifiedAt || "";
    } catch {}
    const createdAt = Date.parse(profile?.createdAt || existingRetention?.created_at || contactToStore?.verifiedAt || now);
    const verifiedAt = Date.parse(contactToStore?.verifiedAt || previousVerifiedAt || "");
    const retentionBase = Math.max(
      Number.isFinite(createdAt) ? createdAt : Date.now(),
      Number.isFinite(verifiedAt) ? verifiedAt : 0
    );
    const hasPersonalData = Boolean(phone || contactToStore || profileToStore);
    const phoneExpiresAt = hasPersonalData && !privileged
      ? new Date(retentionBase + 24 * 60 * 60 * 1000).toISOString()
      : null;
    await env.HISTORY_DB.prepare(
      "INSERT INTO customer_profiles (telegram_id, phone, name, phone_verified, contact_json, profile_json, created_at, updated_at, deleted_at, phone_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?) " +
      "ON CONFLICT(telegram_id) DO UPDATE SET phone=excluded.phone, name=excluded.name, phone_verified=excluded.phone_verified, contact_json=excluded.contact_json, profile_json=excluded.profile_json, updated_at=excluded.updated_at, deleted_at=NULL, phone_expires_at=excluded.phone_expires_at"
    ).bind(id, phone, String(profile?.name || ""),
      contactToStore?.verified || profile?.phoneVerified ? 1 : 0,
      contactToStore ? JSON.stringify(contactToStore) : null,
      profileToStore ? JSON.stringify(profileToStore) : null,
      String(profile?.createdAt || contactToStore?.verifiedAt || now), now, phoneExpiresAt).run();
    return true;
  }
  if (contact) await env.PHONE_BOOK.put("telegram:" + id, JSON.stringify(contact), { expirationTtl: 24 * 60 * 60 });
  if (profile) {
    const storedProfile = { ...profile };
    delete storedProfile.phone;
    await env.PHONE_BOOK.put("customer:profile:" + id, JSON.stringify(storedProfile));
  }
  return true;
}

async function getCustomerProfile(env, userId) {
  return (await getCustomerData(env, userId)).profile;
}

async function getVerifiedPhoneRecord(env, userId) {
  const data = await getCustomerData(env, userId);
  const record = data.contact;
  if (!record) return null;
  if (record.phone) {
    const digits = normalizeAdminPhone(record.phone);
    const privileged = String(userId) === String(env.ADMIN_CHAT_ID);
    if (!privileged) return record;
    if (record.permanent !== true || record.verified !== true) {
      record.permanent = true;
      record.verified = true;
      await saveCustomerData(env, userId, record, data.profile);
    }
  }
  return record;
}

async function saveOrder(env, order, expectedStatus = null) {
  if (!order?.orderId) return false;
  if (!env.HISTORY_DB && expectedStatus !== null) throw new Error("Conditional status update requires D1 availability.");
  const savedOrder = { ...order, _storageUpdatedAt: new Date().toISOString() };
  delete savedOrder.retentionMs;
  const serialized = JSON.stringify(savedOrder);
  const clearFallback = async () => {
    try { await env.PHONE_BOOK?.delete("order-fallback:" + String(savedOrder.orderId)); }
    catch (error) { console.warn("BROASTED stale order fallback cleanup deferred:", String(error?.name || "KVError")); }
  };
  const orderId = String(savedOrder.orderId);
  const kvOptions = (() => {
    const expiresAt = savedOrder.expiresAt || savedOrder.piiExpiresAt;
    return expiresAt
      ? { expiration: Math.floor(Date.parse(expiresAt) / 1000) }
      : { expirationTtl: 365 * 24 * 60 * 60 };
  })();

  if (env.HISTORY_DB) {
    try {
      if (expectedStatus !== null) {
        const result = await env.HISTORY_DB.prepare(
          "UPDATE orders SET telegram_id=?, created_at=?, status=?, total=?, order_json=?, expires_at=?, pii_expires_at=? WHERE order_id=? AND status=?"
        ).bind(
          String(savedOrder.telegramId || ""), String(savedOrder.createdAt || new Date().toISOString()),
          String(savedOrder.status || "pending"), Number(savedOrder.total) || 0, serialized,
          savedOrder.expiresAt ? String(savedOrder.expiresAt) : null,
          savedOrder.piiExpiresAt ? String(savedOrder.piiExpiresAt) : null,
          orderId, String(expectedStatus)
        ).run();
        const changed = Number(result.meta?.changes || 0) === 1;
        if (changed) await clearFallback();
        return changed;
      }
      await env.HISTORY_DB.prepare(
        "INSERT INTO orders (order_id, telegram_id, created_at, status, total, order_json, expires_at, pii_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(order_id) DO UPDATE SET telegram_id=excluded.telegram_id, created_at=excluded.created_at, status=excluded.status, total=excluded.total, order_json=excluded.order_json, expires_at=excluded.expires_at, pii_expires_at=excluded.pii_expires_at"
      ).bind(
        orderId, String(savedOrder.telegramId || ""), String(savedOrder.createdAt || new Date().toISOString()),
        String(savedOrder.status || "pending"), Number(savedOrder.total) || 0, serialized,
        savedOrder.expiresAt ? String(savedOrder.expiresAt) : null,
        savedOrder.piiExpiresAt ? String(savedOrder.piiExpiresAt) : null
      ).run();
      await clearFallback();
      return true;
    } catch (d1Error) {
      // Compare-and-swap updates must never fall back to an unconditional KV write.
      if (expectedStatus !== null) throw new Error("Conditional status update requires D1 availability.");
      // D1 unavailable/quota-limited: fall back to the already-bound KV namespace.
      // Do not acknowledge the order unless this fallback write succeeds.
      try {
        if (!env.PHONE_BOOK) throw new Error("KV fallback is not configured");
        await env.PHONE_BOOK.put("order-fallback:" + orderId, serialized, kvOptions);
        console.warn("BROASTED order saved via KV fallback after D1 failure:", String(d1Error?.name || "D1Error"));
        return true;
      } catch (kvError) {
        console.error("BROASTED order persistence failed in D1 and KV:", String(d1Error?.name || "D1Error"), String(kvError?.name || "KVError"));
        throw new Error("Не удалось сохранить заказ ни в основном, ни в резервном хранилище.");
      }
    }
  }

  if (!env.PHONE_BOOK) throw new Error("Хранилище заказов не настроено.");
  await env.PHONE_BOOK.put("order:" + orderId, serialized, kvOptions);
  return true;
}


// Merge initial Telegram delivery metadata into the latest durable order snapshot.
// A fast admin callback may change the status while the original checkout request
// is still sending messages; an unconditional stale save would revert that status.
async function saveOrderNotificationState(env, orderId, updates, clearFields = []) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await getOrder(env, orderId, true);
    if (!current) throw new Error("Order disappeared while saving Telegram notification state");
    const next = { ...current, ...updates };
    for (const field of clearFields) delete next[field];
    if (!env.HISTORY_DB) {
      await saveOrder(env, next);
      return next;
    }
    if (await saveOrder(env, next, current.status)) return next;
  }
  throw new Error("Order status kept changing while saving Telegram notification state");
}

async function listFallbackOrderIds(env, limit = 1000) {
  const cursorKey = "scheduler:order-fallback-cursor";
  const cursor = await env.PHONE_BOOK.get(cursorKey);
  const listed = await env.PHONE_BOOK.list({
    prefix: "order-fallback:",
    limit,
    ...(cursor ? { cursor } : {})
  });
  const ids = (listed.keys || []).map(entry => entry.name.slice("order-fallback:".length));
  if (listed.list_complete || !listed.cursor) {
    await env.PHONE_BOOK.delete(cursorKey);
  } else {
    await env.PHONE_BOOK.put(cursorKey, listed.cursor, { expirationTtl: 7 * 86400 });
  }
  return ids;
}

async function listScheduledD1OrderIds(env, limit = 1000) {
  const cursorKey = "scheduler:order-d1-cursor";
  let cursor = { priority: -1, orderId: "" };
  try {
    const saved = await env.PHONE_BOOK.get(cursorKey, "json");
    if (saved && [0, 1].includes(Number(saved.priority)) && typeof saved.orderId === "string") {
      cursor = { priority: Number(saved.priority), orderId: saved.orderId };
    }
  } catch (error) {
    console.warn("BROASTED D1 scheduler cursor read failed; starting at queue head:", String(error?.message || error).slice(0, 160));
  }

  const queryPage = async (after) => env.HISTORY_DB.prepare(
    "SELECT order_id, CASE WHEN status IN ('pending', 'accepted', 'preparing', 'ready', 'courier') THEN 0 ELSE 1 END AS queue_priority " +
    "FROM orders WHERE status IN ('pending', 'accepted', 'preparing', 'ready', 'courier', 'completed', 'cancelled') " +
    "AND ((CASE WHEN status IN ('pending', 'accepted', 'preparing', 'ready', 'courier') THEN 0 ELSE 1 END) > ? " +
    "OR ((CASE WHEN status IN ('pending', 'accepted', 'preparing', 'ready', 'courier') THEN 0 ELSE 1 END) = ? AND order_id > ?)) " +
    "ORDER BY queue_priority ASC, order_id ASC LIMIT ?"
  ).bind(after.priority, after.priority, after.orderId, limit).all();

  let result = await queryPage(cursor);
  let rows = result.results || [];
  if (!rows.length && (cursor.priority !== -1 || cursor.orderId)) {
    cursor = { priority: -1, orderId: "" };
    result = await queryPage(cursor);
    rows = result.results || [];
  }

  if (!rows.length) {
    try { await env.PHONE_BOOK.delete(cursorKey); } catch (error) {
      console.warn("BROASTED D1 scheduler cursor reset deferred:", String(error?.message || error).slice(0, 160));
    }
    return [];
  }

  const last = rows[rows.length - 1];
  const nextCursor = { priority: Number(last.queue_priority), orderId: String(last.order_id) };
  try {
    if (rows.length < limit) await env.PHONE_BOOK.delete(cursorKey);
    else await env.PHONE_BOOK.put(cursorKey, JSON.stringify(nextCursor), { expirationTtl: 7 * 86400 });
  } catch (error) {
    console.warn("BROASTED D1 scheduler cursor update deferred:", String(error?.message || error).slice(0, 160));
  }
  return rows.map(row => String(row.order_id));
}

async function getOrder(env, orderId, reconcileFallback = false) {
  let d1Readable = false;
  if (env.HISTORY_DB) {
    try {
      const row = await env.HISTORY_DB.prepare(
        "SELECT order_json FROM orders WHERE order_id = ?"
      ).bind(String(orderId)).first();
      d1Readable = true;
      if (row?.order_json) {
        let primary;
        try { primary = JSON.parse(row.order_json); } catch { return null; }
        // A D1 row may predate a newer KV write made while D1 was unavailable.
        // Reconcile only when the fallback carries a provably newer storage/status timestamp.
        if (primary?.piiRedactedAt) {
          // A redacted D1 record is an irreversible privacy boundary. Never let
          // an older KV fallback restore customer-identifying fields into it.
          if (reconcileFallback && env.PHONE_BOOK) {
            await env.PHONE_BOOK.delete("order-fallback:" + String(orderId)).catch(error =>
              console.warn("BROASTED redacted order fallback cleanup deferred:", String(error?.name || "KVError"))
            );
          }
          return primary;
        }
        if (reconcileFallback && env.PHONE_BOOK) {
          const fallback = await env.PHONE_BOOK.get("order-fallback:" + String(orderId), "json");
          if (fallback) {
            const primaryTime = Date.parse(primary?._storageUpdatedAt || primary?.statusUpdatedAt || "");
            const fallbackTime = Date.parse(fallback?._storageUpdatedAt || fallback?.statusUpdatedAt || "");
            if (Number.isFinite(fallbackTime) && (!Number.isFinite(primaryTime) || fallbackTime > primaryTime)) {
              await saveOrder(env, fallback);
              return fallback;
            }
            // D1 is at least as recent; its successful copy is authoritative.
            await env.PHONE_BOOK.delete("order-fallback:" + String(orderId)).catch(() => {});
          }
        }
        return primary;
      }
    } catch (d1Error) {
      console.warn("BROASTED order read falling back from D1:", String(d1Error?.name || "D1Error"));
    }
  }
  if (!env.PHONE_BOOK) return null;
  let fallbackOrder;
  try {
    fallbackOrder = await env.PHONE_BOOK.get("order-fallback:" + String(orderId), "json");
  } catch (kvError) {
    console.error("BROASTED order read failed in KV:", String(kvError?.name || "KVError"));
    throw new Error("Не удалось прочитать заказ из доступных хранилищ.");
  }
  if (fallbackOrder && d1Readable && env.HISTORY_DB) {
    // D1 is responsive again: replay this fallback record into the primary store.
    // Keep persistence errors distinct from KV read errors; saveOrder only clears
    // the fallback after D1 confirms the write.
    await saveOrder(env, fallbackOrder);
    await env.PHONE_BOOK.delete("order-fallback:" + String(orderId)).catch(() => {});
  }
  return fallbackOrder;
}

async function cleanupLegacyCustomerPhoneRecords(env) {
  // v4 enforces a 24-hour phone lifetime for customers and permanent records for staff.
  if (await env.PHONE_BOOK.get("telegram:cleanup:v4:done")) return;
  let cursor = await env.PHONE_BOOK.get("telegram:cleanup:v4:cursor");
  const page = await env.PHONE_BOOK.list({ prefix: "telegram:", limit: 500, ...(cursor ? { cursor } : {}) });
  for (const entry of page.keys || []) {
    if (entry.name.startsWith("telegram:cleanup:")) continue;
    const userId = entry.name.slice("telegram:".length);
    if (!/^\d+$/.test(userId)) continue;
    const record = await env.PHONE_BOOK.get(entry.name, "json");
    if (!record) continue;
    if (!record.phone) {
      // Old permanent verification-only markers must not bypass the new daily re-verification.
      await env.PHONE_BOOK.delete(entry.name);
      continue;
    }
    const digits = normalizeAdminPhone(record.phone);
    const privileged = userId === String(env.ADMIN_CHAT_ID);
    if (privileged) {
      if (record.permanent !== true || record.verified !== true) {
        record.permanent = true;
        record.verified = true;
        await env.PHONE_BOOK.put(entry.name, JSON.stringify(record));
      }
    } else {
      record.verified = true;
      record.permanent = false;
      await env.PHONE_BOOK.put(entry.name, JSON.stringify(record), { expirationTtl: 24 * 60 * 60 });
    }
  }
  if (page.list_complete || !page.cursor) {
    await env.PHONE_BOOK.put("telegram:cleanup:v4:done", "1");
    await env.PHONE_BOOK.delete("telegram:cleanup:v4:cursor");
  } else {
    await env.PHONE_BOOK.put("telegram:cleanup:v4:cursor", page.cursor, { expirationTtl: TEMPORARY_DATA_RETENTION_SECONDS });
  }
}

async function cleanupOldOrders(env, now) {
  // One-time migration: remove the old three-day TTL from all still-existing indexed orders.
  if (await env.PHONE_BOOK.get("orders:retention:v4:done")) return { scanned: 0, migrated: 0, complete: true };
  const ids = await env.PHONE_BOOK.get("orders:index", "json");
  if (!Array.isArray(ids) || !ids.length) {
    await env.PHONE_BOOK.put("orders:retention:v4:done", "1");
    return { scanned: 0, migrated: 0, complete: true };
  }
  const savedCursor = Number(await env.PHONE_BOOK.get("orders:retention:v4:cursor")) || 0;
  const start = savedCursor >= ids.length ? 0 : savedCursor;
  const batch = ids.slice(start, start + ORDER_CLEANUP_BATCH_SIZE);
  let migrated = 0;
  for (const rawId of batch) {
    const order = await env.PHONE_BOOK.get("order:" + String(rawId), "json");
    if (!order) continue;
    if (await saveOrder(env, order)) migrated++;
  }
  const complete = start + batch.length >= ids.length;
  if (complete) {
    await env.PHONE_BOOK.put("orders:retention:v4:done", "1");
    await env.PHONE_BOOK.delete("orders:retention:v4:cursor");
  } else {
    await env.PHONE_BOOK.put("orders:retention:v4:cursor", String(start + batch.length), { expirationTtl: TEMPORARY_DATA_RETENTION_SECONDS });
  }
  return { scanned: batch.length, migrated, complete };
}

const ORDER_HISTORY_MAX_BYTES = 500 * 1024 * 1024;
const ORDER_HISTORY_WARNING_RATIO = 0.70;
const ORDER_HISTORY_CLEANUP_RATIO = 0.85;
const ORDER_HISTORY_TARGET_RATIO = 0.70;
const ORDER_HISTORY_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
const ORDER_HISTORY_CLEANUP_BATCH_SIZE = 25;
const ORDER_HISTORY_MAX_CLEANUP_BATCHES = 4;

async function archiveAndDeleteOrders(env, rows) {
  const orders = [];
  const customerIds = new Set();
  for (const row of rows || []) {
    const orderId = String(row.order_id || "");
    let order;
    try { order = JSON.parse(String(row.order_json || "")); } catch {}
    // Only completed/cancelled orders with at least one line can be represented
    // in the permanent order archive. Never purge active or malformed records.
    if (!orderId || !order || String(order.orderId || "") !== orderId ||
        !["completed", "cancelled"].includes(order.status) ||
        !Array.isArray(order.items) || !order.items.length) continue;
    orders.push(order);
    if (row.telegram_id) customerIds.add(String(row.telegram_id));
  }
  if (!orders.length) return { deleted: 0, sizeBytes: null, archivePending: true };

  // D1 is the canonical operational copy. Retention and capacity cleanup must
  // not remove it until Google Drive confirms every selected order is archived.
  try {
    const archive = await googleDriveArchiveOrders(env, orders);
    const confirmed = new Set((archive?.confirmedOrderIds || []).map(String));
    const missing = orders.filter(order => !confirmed.has(String(order.orderId)));
    if (missing.length) {
      console.warn("BROASTED order retention deferred; Drive archive did not confirm every order:", missing.length);
      return { deleted: 0, sizeBytes: null, archivePending: true };
    }
  } catch (error) {
    console.warn("BROASTED order retention deferred; Drive archive unavailable:", String(error?.message || error).slice(0, 180));
    return { deleted: 0, sizeBytes: null, archivePending: true };
  }

  const ids = orders.map(order => String(order.orderId));
  // Remove every KV copy before deleting the canonical D1 rows. If KV
  // cleanup fails, abort while D1 still preserves the order for a later retry.
  for (const orderId of ids) {
    for (const key of ["order:" + orderId, "order-fallback:" + orderId, "accepted:" + orderId, "orders:archive:" + orderId]) {
      await env.PHONE_BOOK.delete(key);
    }
  }
  const placeholders = ids.map(() => "?").join(",");
  const deletion = await env.HISTORY_DB.prepare(
    "DELETE FROM orders WHERE order_id IN (" + placeholders + ")"
  ).bind(...ids).run();
  const deleted = Number(deletion.meta?.changes || 0);
  if (deleted !== ids.length) {
    throw new Error("Order retention delete count did not match the archived batch.");
  }
  const globalIndex = await env.PHONE_BOOK.get("orders:index", "json");
  if (Array.isArray(globalIndex)) {
    const removed = new Set(ids);
    await env.PHONE_BOOK.put("orders:index", JSON.stringify(globalIndex.filter(id => !removed.has(String(id)))));
  }
  for (const customerId of customerIds) {
    const key = "customer:orders:" + customerId;
    const customerIndex = await env.PHONE_BOOK.get(key, "json");
    if (Array.isArray(customerIndex)) {
      const removed = new Set(ids);
      await env.PHONE_BOOK.put(key, JSON.stringify(customerIndex.filter(id => !removed.has(String(id)))));
    }
  }
  return {
    deleted,
    sizeBytes: Number(deletion.meta?.size_after) || null,
    archivePending: false
  };
}

async function migrateCustomerPhoneRetention(env) {
  if (!env.HISTORY_DB || !env.PHONE_BOOK) return;
  if (await env.PHONE_BOOK.get("customer:phone-retention:v1:done")) return;
  const rows = await env.HISTORY_DB.prepare(
    "SELECT telegram_id, phone, contact_json, created_at FROM customer_profiles " +
    "WHERE phone <> '' AND phone_expires_at IS NULL AND deleted_at IS NULL LIMIT 200"
  ).all();
  for (const row of rows.results || []) {
    const id = String(row.telegram_id || "");
    const phone = String(row.phone || "");
    const digits = normalizeAdminPhone(phone);
    let privileged = id === String(env.ADMIN_CHAT_ID || "");
    if (!privileged && digits) {
      try { privileged = Boolean(await env.PHONE_BOOK.get("admin-phone:" + digits)); } catch {}
    }
    let verifiedAt = Date.parse(row.created_at || new Date().toISOString());
    try {
      const contact = row.contact_json ? JSON.parse(row.contact_json) : null;
      const parsed = Date.parse(contact?.verifiedAt || "");
      if (Number.isFinite(parsed)) verifiedAt = parsed;
    } catch {}
    const expiresAt = privileged
      ? "9999-12-31T23:59:59.999Z"
      : new Date((Number.isFinite(verifiedAt) ? verifiedAt : Date.now()) + 24 * 60 * 60 * 1000).toISOString();
    await env.HISTORY_DB.prepare(
      "UPDATE customer_profiles SET phone_expires_at = ? WHERE telegram_id = ? AND phone_expires_at IS NULL"
    ).bind(expiresAt, id).run();
  }
  const remaining = await env.HISTORY_DB.prepare(
    "SELECT COUNT(*) AS remaining FROM customer_profiles WHERE phone <> '' AND phone_expires_at IS NULL AND deleted_at IS NULL"
  ).first();
  if (Number(remaining?.remaining || 0) === 0) {
    await env.PHONE_BOOK.put("customer:phone-retention:v1:done", "1");
  }
}

async function migrateCustomerPersonalDataRetentionV2(env) {
  if (!env.HISTORY_DB || !env.PHONE_BOOK) return;
  if (await env.PHONE_BOOK.get("customer:personal-retention:v2:done")) return;
  const rows = await env.HISTORY_DB.prepare(
    "SELECT telegram_id, created_at, contact_json FROM customer_profiles " +
    "WHERE deleted_at IS NULL AND phone_expires_at IS NULL " +
    "AND (phone <> '' OR contact_json IS NOT NULL OR profile_json IS NOT NULL) LIMIT 200"
  ).all();
  for (const row of rows.results || []) {
    const id = String(row.telegram_id || "");
    if (!id || id === String(env.ADMIN_CHAT_ID || "")) continue;
    let verifiedAt = 0;
    try {
      const contact = row.contact_json ? JSON.parse(row.contact_json) : null;
      const parsed = Date.parse(contact?.verifiedAt || "");
      if (Number.isFinite(parsed)) verifiedAt = parsed;
    } catch {}
    const createdAt = Date.parse(row.created_at || "");
    const base = Math.max(Number.isFinite(createdAt) ? createdAt : Date.now(), verifiedAt);
    const expiresAt = new Date(base + 24 * 60 * 60 * 1000).toISOString();
    await env.HISTORY_DB.prepare(
      "UPDATE customer_profiles SET phone_expires_at = ? WHERE telegram_id = ? AND phone_expires_at IS NULL"
    ).bind(expiresAt, id).run();
  }
  const remaining = await env.HISTORY_DB.prepare(
    "SELECT COUNT(*) AS remaining FROM customer_profiles WHERE deleted_at IS NULL AND phone_expires_at IS NULL " +
    "AND telegram_id <> ? AND (phone <> '' OR contact_json IS NOT NULL OR profile_json IS NOT NULL)"
  ).bind(String(env.ADMIN_CHAT_ID || "")).first();
  if (Number(remaining?.remaining || 0) === 0) {
    await env.PHONE_BOOK.put("customer:personal-retention:v2:done", "1");
  }
}

async function redactCustomerOrderPersonalData(env, userId, now) {
  const rows = await env.HISTORY_DB.prepare(
    "SELECT order_id, order_json FROM orders WHERE telegram_id = ?"
  ).bind(String(userId)).all();
  let redactedOrders = 0;
  let kvCleanupComplete = true;
  for (const row of rows.results || []) {
    const orderId = String(row.order_id || "");
    if (!orderId) continue;
    let order = {};
    try { order = JSON.parse(row.order_json || "{}"); } catch {}
    for (const field of ["customer", "phone", "address", "deliveryPoint", "deliveryDetails", "comment", "message", "adminChatIds", "telegramId", "chatId", "messageId", "messageTargets", "orderUrl"]) delete order[field];
    order.piiRedactedAt = now;
    delete order.piiExpiresAt;
    const serialized = JSON.stringify(order);
    await env.HISTORY_DB.prepare(
      "UPDATE orders SET order_json = ?, pii_expires_at = NULL, telegram_id = NULL WHERE order_id = ?"
    ).bind(serialized, orderId).run();
    try {
      const expiresAt = order.expiresAt ? Date.parse(order.expiresAt) : NaN;
      await env.PHONE_BOOK.put("order:" + orderId, serialized, Number.isFinite(expiresAt)
        ? { expiration: Math.floor(expiresAt / 1000) }
        : { expirationTtl: 365 * 24 * 60 * 60 });
    } catch {
      try { await env.PHONE_BOOK.delete("order:" + orderId); }
      catch { kvCleanupComplete = false; }
    }
    for (const key of ["order-fallback:" + orderId, "orders:archive:" + orderId, "accepted:" + orderId]) {
      try { await env.PHONE_BOOK.delete(key); } catch { kvCleanupComplete = false; }
    }
    redactedOrders++;
  }
  return { redactedOrders, kvCleanupComplete };
}

async function purgeCustomerPersonalData(env, userId, now = new Date().toISOString()) {
  if (!env.HISTORY_DB || !env.PHONE_BOOK) throw new Error("Хранилище профилей и заказов недоступно");
  const id = String(userId);
  const active = await env.HISTORY_DB.prepare(
    "SELECT order_id FROM orders WHERE telegram_id = ? AND status NOT IN ('completed', 'cancelled') LIMIT 1"
  ).bind(id).first();
  if (active) throw new Error("Нельзя удалить профиль, пока есть незавершённый заказ.");

  const orderIds = new Set();
  const dbRows = await env.HISTORY_DB.prepare(
    "SELECT order_id FROM orders WHERE telegram_id = ?"
  ).bind(id).all();
  for (const row of dbRows.results || []) if (row.order_id) orderIds.add(String(row.order_id));
  let kvCleanupComplete = true;

  // Customer-specific index is the fast path. Do not scan the entire KV namespace.
  try {
    const customerOrderIds = await env.PHONE_BOOK.get("customer:orders:" + id, "json");
    if (Array.isArray(customerOrderIds)) for (const orderId of customerOrderIds) orderIds.add(String(orderId));
  } catch (error) {
    kvCleanupComplete = false;
    console.error("Profile deletion customer order index read failed:", String(error?.name || "KVError"));
  }

  // Best-effort discovery of legacy orphaned KV copies. Listing failures must
  // not abort deletion of canonical D1 records.
  for (const prefix of ["order:", "order-fallback:", "orders:archive:"]) {
    let cursor;
    try {
      do {
        const page = await env.PHONE_BOOK.list({ prefix, limit: 500, ...(cursor ? { cursor } : {}) });
        for (const entry of page.keys || []) {
          try {
            const value = await env.PHONE_BOOK.get(entry.name);
            if (!value) continue;
            const order = JSON.parse(value);
            const owner = String(order.telegramId || order.telegram_id || order.userId || order.customer?.telegramId || "");
            if (owner === id) orderIds.add(String(order.orderId || entry.name.slice(prefix.length)));
          } catch {}
        }
        cursor = page.list_complete ? null : page.cursor;
        if (!page.list_complete && !cursor) throw new Error("KV listing returned no continuation cursor");
      } while (cursor);
    } catch (error) {
      kvCleanupComplete = false;
      console.error("Profile deletion legacy KV scan failed:", prefix, String(error?.name || "KVError"));
    }
  }

  for (const orderId of orderIds) {
    for (const key of ["order:" + orderId, "order-fallback:" + orderId, "accepted:" + orderId, "orders:archive:" + orderId]) {
      try { await env.PHONE_BOOK.delete(key); }
      catch (error) { kvCleanupComplete = false; console.error("Profile deletion KV key cleanup failed:", String(error?.name || "KVError")); }
    }
    const markerPrefix = "order-status:" + id + ":" + orderId;
    try {
      let cursor;
      do {
        const page = await env.PHONE_BOOK.list({ prefix: markerPrefix, limit: 500, ...(cursor ? { cursor } : {}) });
        for (const entry of page.keys || []) {
          try { await env.PHONE_BOOK.delete(entry.name); } catch { kvCleanupComplete = false; }
        }
        cursor = page.list_complete ? null : page.cursor;
        if (!page.list_complete && !cursor) throw new Error("KV marker listing returned no cursor");
      } while (cursor);
    } catch (error) {
      kvCleanupComplete = false;
      console.error("Profile deletion status marker cleanup failed:", String(error?.name || "KVError"));
    }
  }

  await env.HISTORY_DB.prepare("DELETE FROM orders WHERE telegram_id = ?").bind(id).run();
  for (const orderId of orderIds) {
    await env.HISTORY_DB.prepare("DELETE FROM orders WHERE order_id = ?").bind(orderId).run();
  }
  await env.HISTORY_DB.prepare("DELETE FROM customer_profiles WHERE telegram_id = ?").bind(id).run();

  for (const key of ["customer:orders:" + id, "customer:profile:" + id, "telegram:" + id]) {
    try { await env.PHONE_BOOK.delete(key); }
    catch (error) { kvCleanupComplete = false; console.error("Profile deletion customer KV cleanup failed:", String(error?.name || "KVError")); }
  }
  try {
    const index = await env.PHONE_BOOK.get("orders:index", "json");
    if (Array.isArray(index)) await env.PHONE_BOOK.put("orders:index", JSON.stringify(index.filter(orderId => !orderIds.has(String(orderId)))));
  } catch (error) {
    kvCleanupComplete = false;
    console.error("Profile deletion global order index update failed:", String(error?.name || "KVError"));
  }
  return { deletedOrders: orderIds.size, kvCleanupComplete };
}

async function purgeExpiredCustomerPersonalData(env, userId, now = new Date().toISOString()) {
  if (!env.HISTORY_DB) return false;
  const id = String(userId);
  const profile = await env.HISTORY_DB.prepare(
    "SELECT phone_expires_at, deleted_at FROM customer_profiles WHERE telegram_id = ?"
  ).bind(id).first();
  if (!profile) return false;
  if (profile.deleted_at) {
    // Clean up old tombstones left by the previous implementation.
    await env.HISTORY_DB.prepare("DELETE FROM customer_profiles WHERE telegram_id = ? AND deleted_at IS NOT NULL").bind(id).run();
    for (const key of ["telegram:" + id, "customer:profile:" + id, "customer:orders:" + id]) {
      try { await env.PHONE_BOOK.delete(key); } catch {}
    }
    return true;
  }
  if (!profile.phone_expires_at || Date.parse(profile.phone_expires_at) > Date.parse(now)) return false;
  const active = await env.HISTORY_DB.prepare(
    "SELECT 1 AS active FROM orders WHERE telegram_id = ? AND status NOT IN ('completed', 'cancelled') LIMIT 1"
  ).bind(id).first();
  if (active) return false;
  await purgeCustomerPersonalData(env, id, now);
  return true;
}

async function cleanupExpiredCustomerPhones(env) {
  if (!env.HISTORY_DB) return;
  const now = new Date().toISOString();
  const rows = await env.HISTORY_DB.prepare(
    "SELECT telegram_id FROM customer_profiles WHERE (deleted_at IS NOT NULL OR (phone_expires_at IS NOT NULL AND phone_expires_at <= ?)) " +
    "AND NOT EXISTS (SELECT 1 FROM orders WHERE orders.telegram_id = customer_profiles.telegram_id AND orders.status NOT IN ('completed', 'cancelled')) LIMIT 100"
  ).bind(now).all();
  for (const row of rows.results || []) {
    await purgeExpiredCustomerPersonalData(env, String(row.telegram_id), now);
  }
}

async function migrateOrderPiiRetention(env) {
  if (!env.HISTORY_DB) return;
  // D1 is the migration cursor: rows leave this query as soon as they receive an expiry.
  const rows = await env.HISTORY_DB.prepare(
    "SELECT order_id, created_at, status, order_json FROM orders " +
    "WHERE pii_expires_at IS NULL AND status IN ('completed', 'cancelled') LIMIT 100"
  ).all();
  for (const row of rows.results || []) {
    let order = {};
    try { order = JSON.parse(row.order_json || "{}"); } catch {}
    const terminalAt = Date.parse(order.completedAt || order.cancelledAt || row.created_at || new Date().toISOString());
    const expiresAt = new Date((Number.isFinite(terminalAt) ? terminalAt : Date.now()) + 24 * 60 * 60 * 1000).toISOString();
    order.piiExpiresAt = expiresAt;
    await env.HISTORY_DB.prepare(
      "UPDATE orders SET pii_expires_at = ?, order_json = ? WHERE order_id = ? AND pii_expires_at IS NULL"
    ).bind(expiresAt, JSON.stringify(order), String(row.order_id)).run();
  }
}

async function cleanupExpiredOrderPii(env, now) {
  if (!env.HISTORY_DB || !env.PHONE_BOOK) return;
  const rows = await env.HISTORY_DB.prepare(
    "SELECT order_id, order_json FROM orders WHERE pii_expires_at IS NOT NULL AND pii_expires_at <= ? LIMIT 100"
  ).bind(new Date(now).toISOString()).all();
  for (const row of rows.results || []) {
    let order;
    try { order = JSON.parse(row.order_json || "{}"); } catch { order = {}; }
    for (const field of ["customer", "phone", "address", "deliveryPoint", "deliveryDetails", "comment", "message", "adminChatIds", "telegramId", "chatId", "messageId", "messageTargets", "orderUrl"]) {
      delete order[field];
    }
    order.piiRedactedAt = new Date(now).toISOString();
    delete order.piiExpiresAt;
    const serialized = JSON.stringify(order);
    await env.HISTORY_DB.prepare(
      "UPDATE orders SET order_json = ?, telegram_id = NULL WHERE order_id = ?" 
    ).bind(serialized, String(row.order_id)).run();
    let cacheDeleted = true;
    for (const key of ["order:" + String(row.order_id), "order-fallback:" + String(row.order_id), "orders:archive:" + String(row.order_id)]) {
      try { await env.PHONE_BOOK.delete(key); }
      catch { cacheDeleted = false; }
    }
    if (cacheDeleted) {
      await env.HISTORY_DB.prepare(
        "UPDATE orders SET pii_expires_at = NULL WHERE order_id = ?"
      ).bind(String(row.order_id)).run();
    } else {
      // Retry after a day rather than hammering KV while its daily write/delete quota is exhausted.
      const retryAt = new Date(now + 24 * 60 * 60 * 1000).toISOString();
      await env.HISTORY_DB.prepare(
        "UPDATE orders SET pii_expires_at = ? WHERE order_id = ?"
      ).bind(retryAt, String(row.order_id)).run();
    }
  }
}

async function cleanupExpiredTestOrders(env, now) {
  if (!env.HISTORY_DB || !env.PHONE_BOOK) return;
  const expired = await env.HISTORY_DB.prepare(
    "SELECT order_id, telegram_id, created_at, status, order_json FROM orders " +
    "WHERE expires_at IS NOT NULL AND expires_at <= ? AND status IN ('completed', 'cancelled') ORDER BY expires_at ASC LIMIT ?"
  ).bind(new Date(now).toISOString(), ORDER_CLEANUP_BATCH_SIZE).all();
  if (expired.results?.length) await archiveAndDeleteOrders(env, expired.results);
}

async function cleanupUnusedArchiveCopies(env) {
  if (!env.PHONE_BOOK) return;
  try {
    if (await env.PHONE_BOOK.get("orders:archive-cleanup:done")) return;
    let cursor = await env.PHONE_BOOK.get("orders:archive-cleanup:cursor");
    const page = await env.PHONE_BOOK.list({
      prefix: "orders:archive:",
      limit: 1000,
      ...(cursor ? { cursor } : {})
    });
    for (const entry of page.keys || []) {
      await env.PHONE_BOOK.delete(entry.name);
    }
    if (page.list_complete || !page.cursor) {
      await env.PHONE_BOOK.put("orders:archive-cleanup:done", "1");
      await env.PHONE_BOOK.delete("orders:archive-cleanup:cursor");
    } else {
      await env.PHONE_BOOK.put("orders:archive-cleanup:cursor", page.cursor, {
        expirationTtl: TEMPORARY_DATA_RETENTION_SECONDS
      });
    }
  } catch (error) {
    // Cleanup is best-effort and must never interrupt order processing.
    console.warn("BROASTED legacy archive cleanup deferred:", String(error?.message || error).slice(0, 160));
  }
}

async function monitorOrderHistory(env, now) {
  if (!env.HISTORY_DB || !env.PHONE_BOOK) return;
  const today = new Date(now).toISOString().slice(0, 10);
  if (await env.PHONE_BOOK.get("orders:storage:checked-date") === today) return;

  const before = await env.HISTORY_DB.prepare(
    "SELECT COUNT(*) AS order_count FROM orders"
  ).all();
  let orderCount = Number(before.results?.[0]?.order_count) || 0;
  let sizeBytes = Number(before.meta?.size_after) || 0;
  if (!sizeBytes) {
    const fallback = await env.HISTORY_DB.prepare(
      "SELECT COALESCE(SUM(length(order_json)), 0) AS json_bytes FROM orders"
    ).all();
    sizeBytes = Number(fallback.results?.[0]?.json_bytes) || 0;
  }

  const cutoff = new Date(now - ORDER_HISTORY_RETENTION_MS).toISOString();
  let removed = 0;
  let batches = 0;

  // Routine retention: remove all orders older than 12 months; no second PII archive is created.
  const expired = await env.HISTORY_DB.prepare(
    "SELECT order_id, telegram_id, created_at, status, order_json FROM orders " +
    "WHERE created_at < ? " +
    "ORDER BY created_at ASC LIMIT ?"
  ).bind(cutoff, ORDER_HISTORY_CLEANUP_BATCH_SIZE).all();
  if (expired.results?.length) {
    const result = await archiveAndDeleteOrders(env, expired.results);
    removed += result.deleted;
    if (result.sizeBytes !== null) sizeBytes = result.sizeBytes;
    batches++;
  }

  // Capacity protection: if the database reaches 85%, remove the oldest
  // completed/cancelled orders (even if younger than 12 months) until below 70%.
  while (sizeBytes >= ORDER_HISTORY_MAX_BYTES * ORDER_HISTORY_CLEANUP_RATIO &&
         batches < ORDER_HISTORY_MAX_CLEANUP_BATCHES) {
    const candidates = await env.HISTORY_DB.prepare(
      "SELECT order_id, telegram_id, created_at, status, order_json FROM orders " +
      "WHERE status IN ('completed', 'cancelled') ORDER BY created_at ASC LIMIT ?"
    ).bind(ORDER_HISTORY_CLEANUP_BATCH_SIZE).all();
    if (!candidates.results?.length) break;
    const result = await archiveAndDeleteOrders(env, candidates.results);
    if (!result.deleted) break;
    removed += result.deleted;
    if (result.sizeBytes !== null) sizeBytes = result.sizeBytes;
    else break;
    batches++;
    if (sizeBytes < ORDER_HISTORY_MAX_BYTES * ORDER_HISTORY_TARGET_RATIO) break;
  }

  orderCount = Math.max(0, orderCount - removed);
  const percent = Math.round(sizeBytes / ORDER_HISTORY_MAX_BYTES * 100);
  const previousStage = await env.PHONE_BOOK.get("orders:storage:alert-stage") || "normal";
  let stage = "normal";
  if (sizeBytes >= ORDER_HISTORY_MAX_BYTES * ORDER_HISTORY_CLEANUP_RATIO) stage = "critical";
  else if (sizeBytes >= ORDER_HISTORY_MAX_BYTES * ORDER_HISTORY_WARNING_RATIO) stage = "warning";

  if (stage !== previousStage && env.BOT_TOKEN && env.ADMIN_CHAT_ID) {
    let message = "";
    if (stage === "warning") {
      message = "⚠️ BROASTED: база истории заказов занята примерно на " + percent +
        "% от контрольного лимита 500 МБ. Удаление старых завершённых заказов начнётся при 85%.";
    } else if (stage === "critical") {
      message = "🚨 BROASTED: база истории заказов достигла " + percent +
        "% от контрольного лимита 500 МБ. Удалено старых заказов: " + removed + ".";
      if (sizeBytes >= ORDER_HISTORY_MAX_BYTES * ORDER_HISTORY_CLEANUP_RATIO) {
        message += " Свободного места пока недостаточно; активные заказы не удалялись.";
      }
    } else if (previousStage !== "normal") {
      message = "✅ BROASTED: нагрузка на хранилище истории заказов снизилась до " + percent + "%.";
    }
    if (message) {
      try {
        await telegramCall(env, "sendMessage", {
          chat_id: env.ADMIN_CHAT_ID,
          text: message,
          disable_web_page_preview: true
        });
        await env.PHONE_BOOK.put("orders:storage:alert-stage", stage);
      } catch (error) {
        console.error("BROASTED storage alert failed", String(error?.message || error).slice(0, 200));
      }
    }
  } else if (stage === "normal" && previousStage === "normal") {
    // Keep the state explicit so a future threshold crossing is detected.
    await env.PHONE_BOOK.put("orders:storage:alert-stage", "normal");
  }

  await env.PHONE_BOOK.put("orders:storage:last-report", JSON.stringify({
    checkedAt: new Date(now).toISOString(),
    orderCount,
    sizeBytes,
    percent,
    removed,
    stage
  }));
  await env.PHONE_BOOK.put("orders:storage:checked-date", today);
}

function orderKeyboard(orderId, orderUrl, status = "pending", mode = "pickup") {
  const delivery = mode === "delivery";
  const actions = {
    pending: ["accepted", "✅ Принять заказ"],
    accepted: ["preparing", "👨‍🍳 Начать готовить"],
    preparing: ["ready", "🎉 Заказ готов"],
    ready: delivery ? ["courier", "🚴 Передан курьеру"] : ["completed", "📦 Заказ выдан"],
    courier: ["completed", "🏁 Заказ доставлен"]
  };
  const action = actions[status];
  return { inline_keyboard: [
    [{ text: "📲 Открыть заказ", url: orderUrl }],
    ...(action ? [[{ text: action[1], callback_data: "status:" + orderId + ":" + action[0] }]] : []),
    ...(!["completed", "cancelled"].includes(status) ? [[{ text: "❌ Отменить заказ", callback_data: "status:" + orderId + ":cancelled" }]] : [])
  ] };
}

async function notifyCustomerStatus(env, order) {
  if (!order?.telegramId || !Array.isArray(order.statusHistory)) return;
  const labels = {
    accepted: ["✅ Заказ принят!", "Заведение подтвердило ваш заказ. Скоро начнём приготовление."],
    preparing: ["👨‍🍳 Ваш заказ готовится!", "Кухня уже занимается вашим заказом."],
    ready: ["🎉 Ваш заказ готов!", "Заказ готовится к выдаче или передаче курьеру."],
    courier: ["🚴 Заказ передан курьеру!", "Курьер забрал ваш заказ и направляется к вам."],
    completed: ["✅ Заказ завершён", order.mode === "delivery" ? "Заказ доставлен. Спасибо, что выбрали BROASTED!" : "Спасибо, что выбрали BROASTED!"],
    cancelled: ["❌ Заказ отменён", "Если у вас есть вопросы, свяжитесь с BROASTED по телефону: +7 (911) 922-63-36."]
  };
  let changed = false;
  for (const event of order.statusHistory) {
    if (event.notifiedAt || !labels[event.status]) continue;
    const [title, description] = labels[event.status];
    const completedMessage = event.status === "completed";
    try {
      await telegramCall(env, "sendMessage", {
        chat_id: order.telegramId,
        text: title + "\nЗаказ: " + order.orderId + "\n\n" + (completedMessage
          ? "Спасибо, что выбрали BROASTED!\n\nБудем благодарны, если вы поделитесь впечатлением и оставите отзыв на Яндекс Картах. Ваша оценка помогает нам становиться лучше и помогает другим гостям выбрать нас."
          : description),
        disable_web_page_preview: true,
        ...(completedMessage ? {
          reply_markup: {
            inline_keyboard: [[{
              text: "Оставить отзыв на Яндекс Картах",
              url: "https://yandex.ru/maps/org/broasted/42546334922?si=0qyn8n76gtndren1n8bzp2nh7m"
            }]]
          }
        } : {})
      });
    } catch (error) {
      event.notificationError = String(error?.message || "Telegram notification failed").slice(0, 180);
      await saveOrder(env, order);
      break;
    }

    // Telegram accepted the message. Persist that fact outside the send catch:
    // a D1/KV write failure is a storage error, not a Telegram delivery failure.
    event.notifiedAt = new Date().toISOString();
    delete event.notificationError;
    await saveOrder(env, order);
  }
  return order.statusHistory.filter(event => labels[event.status]).every(event => Boolean(event.notifiedAt));
}



function customerOrderCreatedMessage(order) {
  const statusLabels = {
    pending: "⏳ Ожидает подтверждения",
    accepted: "✅ Заказ принят",
    preparing: "👨‍🍳 Готовится",
    ready: "🎉 Готов к выдаче",
    courier: "🚴 Передан курьеру",
    completed: order.mode === "delivery" ? "🏁 Доставлен" : "📦 Выдан",
    cancelled: "❌ Отменён"
  };
  return [
    "🍗 <b>ЗАКАЗ BROASTED ОФОРМЛЕН!</b>", "", "━━━━━━━━━━━━━━━━━━",
    "🧾 Номер: <code>" + escapeHtml(order.orderId) + "</code>",
    "💳 Сумма: <b>" + Number(order.total || 0).toLocaleString("ru-RU") + " ₽</b>",
    "⏳ Статус: " + (statusLabels[order.status] || statusLabels.pending),
    "━━━━━━━━━━━━━━━━━━", "", "🔔 <b>Не пропустите обновления заказа</b>",
    "Включите уведомления в Telegram: откройте чат BROASTED → нажмите на название сверху → «Уведомления» → включите звук."
  ].join("\n");
}

async function notifyCustomerOrderCreated(env, order) {
  if (!order?.telegramId) return true;
  if (order.customerOrderNotificationSentAt) return true;
  const attemptedAt = new Date().toISOString();
  const attempts = Number(order.customerOrderNotificationAttempts || 0) + 1;
  try {
    await telegramCall(env, "sendMessage", {
      chat_id: order.telegramId, text: customerOrderCreatedMessage(order), parse_mode: "HTML",
      disable_notification: false, disable_web_page_preview: true
    });
  } catch (error) {
    await saveOrderNotificationState(env, order.orderId, {
      customerOrderNotificationAttempts: attempts,
      customerOrderNotificationLastAttemptAt: attemptedAt,
      lastCustomerOrderNotificationError: String(error?.message || "Telegram customer notification failed").slice(0, 180)
    });
    console.warn("BROASTED customer order notification queued for retry:", String(error?.message || error).slice(0, 180));
    return false;
  }
  await saveOrderNotificationState(env, order.orderId, {
    customerOrderNotificationSentAt: new Date().toISOString(),
    customerOrderNotificationAttempts: attempts,
    customerOrderNotificationLastAttemptAt: attemptedAt
  }, ["lastCustomerOrderNotificationError"]);
  return true;
}


async function updateTelegramOrderMessages(env, order) {
  if (!order?.message || !order?.orderUrl) return false;
  const labels = {
    pending: "⏳ <b>ОЖИДАЕТ ПРИНЯТИЯ</b>",
    accepted: "✅ <b>ЗАКАЗ ПРИНЯТ</b>",
    preparing: "👨‍🍳 <b>ЗАКАЗ ГОТОВИТСЯ</b>",
    ready: "🎉 <b>ЗАКАЗ ГОТОВ</b>",
    courier: "🚴 <b>ПЕРЕДАН КУРЬЕРУ</b>",
    completed: order.mode === "delivery" ? "🏁 <b>ЗАКАЗ ДОСТАВЛЕН</b>" : "📦 <b>ЗАКАЗ ВЫДАН</b>",
    cancelled: "❌ <b>ЗАКАЗ ОТМЕНЁН</b>"
  };
  const targets = Array.isArray(order.messageTargets) && order.messageTargets.length
    ? order.messageTargets
    : order.chatId && order.messageId ? [{ chatId: order.chatId, messageId: order.messageId }] : [];
  const activeTargets = await filterMutedAdminIds(env, targets.map(target => String(target.chatId)));
  const activeTargetSet = new Set(activeTargets);
  const targetsToUpdate = targets.filter(target => activeTargetSet.has(String(target.chatId)));
  if (!targetsToUpdate.length) return true;

  // Avoid editing every admin message on every one-minute cron tick.
  // Include message identities so newly added admin recipients are still updated.
  const targetSignature = targetsToUpdate
    .map(target => String(target.chatId) + ":" + String(target.messageId))
    .sort()
    .join("|");
  const markerKey = "telegram-order-status:" + String(order.orderId);
  const expectedMarker = JSON.stringify({ status: String(order.status || ""), targets: targetSignature });
  try {
    if (await env.PHONE_BOOK.get(markerKey) === expectedMarker) return true;
  } catch (error) {
    console.warn("BROASTED Telegram status marker read deferred:", String(error?.message || error).slice(0, 120));
  }

  let allDelivered = true;
  for (const target of targetsToUpdate) {
    try {
      await telegramCall(env, "editMessageText", {
        chat_id: target.chatId,
        message_id: target.messageId,
        text: order.message + "\n\n" + (labels[order.status] || "Статус заказа обновлён"),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: orderKeyboard(order.orderId, order.orderUrl, order.status, order.mode)
      });
    } catch (error) {
      const message = String(error?.message || error);
      if (!/message is not modified/i.test(message)) {
        allDelivered = false;
        console.error("BROASTED Telegram order message update failed", message.slice(0, 160));
      }
    }
  }
  if (allDelivered && env.PHONE_BOOK) {
    try {
      await env.PHONE_BOOK.put(markerKey, expectedMarker, { expirationTtl: 30 * 86400 });
    } catch (error) {
      console.warn("BROASTED Telegram status marker write deferred:", String(error?.message || error).slice(0, 120));
    }
  }
  return allDelivered;
}

async function cleanupLegacyOrderStatusMarkers(env) {
  const doneKey = "orders:status-markers:cleanup:v1:done";
  if (await env.PHONE_BOOK.get(doneKey)) return;
  let cursor;
  do {
    const page = await env.PHONE_BOOK.list({ prefix: "order-status:", limit: 500, ...(cursor ? { cursor } : {}) });
    for (const entry of page.keys || []) {
      await env.PHONE_BOOK.delete(entry.name);
    }
    cursor = page.list_complete ? null : page.cursor;
    if (!page.list_complete && !cursor) throw new Error("KV status-marker cleanup returned no continuation cursor");
  } while (cursor);
  await env.PHONE_BOOK.put(doneKey, "1");
}

async function deleteFinishedOrder(env, order) {
  if (!order?.orderId || !["completed", "cancelled"].includes(order.status)) return false;
  const orderId = String(order.orderId);
  const telegramId = String(order.telegramId || "");
  if (env.PHONE_BOOK) {
    // Keep a minimal, non-personal status receipt so the buyer's app can show
    // the final state after the full order record is cleaned up.
    if (telegramId) {
      const statusReceipt = {
        orderId,
        status: order.status,
        statusUpdatedAt: order.statusUpdatedAt || order.completedAt || order.cancelledAt || null,
        statusHistory: Array.isArray(order.statusHistory)
          ? order.statusHistory.map(event => ({ status: String(event.status || ""), at: event.at || null }))
          : []
      };
      await env.PHONE_BOOK.put(
        "order-status:" + telegramId + ":" + orderId,
        JSON.stringify(statusReceipt),
        { expirationTtl: 365 * 24 * 60 * 60 }
      );
    }
    // Remove every KV copy before deleting the D1 source; otherwise a fallback could resurrect the order.
    for (const key of ["order:" + orderId, "order-fallback:" + orderId, "accepted:" + orderId]) {
      await env.PHONE_BOOK.delete(key);
    }
    const ids = await env.PHONE_BOOK.get("orders:index", "json").catch(() => null);
    if (Array.isArray(ids)) await env.PHONE_BOOK.put("orders:index", JSON.stringify(ids.filter(id => String(id) !== orderId)));
    if (telegramId) {
      const customerIds = await env.PHONE_BOOK.get("customer:orders:" + telegramId, "json").catch(() => null);
      if (Array.isArray(customerIds)) await env.PHONE_BOOK.put("customer:orders:" + telegramId, JSON.stringify(customerIds.filter(id => String(id) !== orderId)));
    }
  }
  if (env.HISTORY_DB) {
    await env.HISTORY_DB.prepare("DELETE FROM orders WHERE order_id = ?").bind(orderId).run();
  }
  return true;
}

async function adjustOrderStock(env, reservations, delta) {
  // Merge repeated product IDs before building the D1 json_set expression.
  // SQLite evaluates each json_extract against the original column value, so
  // duplicate paths would otherwise overwrite one another instead of summing.
  const quantitiesByProduct = new Map();
  for (const item of (Array.isArray(reservations) ? reservations : [])) {
    const productId = String(item?.productId || "");
    const qty = Number(item?.qty);
    if (!/^\d+$/.test(productId) || !Number.isSafeInteger(qty) || qty < 1) continue;
    const combined = (quantitiesByProduct.get(productId) || 0) + qty;
    if (!Number.isSafeInteger(combined)) throw new Error("Invalid stock reservation quantity");
    quantitiesByProduct.set(productId, combined);
  }
  const entries = [...quantitiesByProduct].map(([productId, qty]) => ({ productId, qty }));
  if (!entries.length) return [];
  if (delta !== -1 && delta !== 1) throw new Error("Invalid stock adjustment");

  if (env.HISTORY_DB) {
    const row = await env.HISTORY_DB.prepare(
      "SELECT product_stocks_json FROM menu_metadata WHERE menu_id = 'shared'"
    ).first();
    let stocks = {};
    try { stocks = JSON.parse(row?.product_stocks_json || "{}"); } catch {}
    const applicable = entries.filter(item => Number.isInteger(stocks[item.productId]));
    if (delta < 0 && applicable.length !== entries.length) return null;
    if (!applicable.length) return [];

    const setParts = [];
    const setBindings = [];
    const whereParts = [];
    const whereBindings = [];
    for (const item of applicable) {
      const path = '$."' + item.productId + '"';
      setParts.push("?, CAST(CAST(json_extract(product_stocks_json, ?) AS INTEGER) + ? AS INTEGER)");
      setBindings.push(path, path, delta * item.qty);
      if (delta < 0) {
        whereParts.push("json_type(product_stocks_json, ?) = 'integer' AND CAST(json_extract(product_stocks_json, ?) AS INTEGER) >= ?");
        whereBindings.push(path, path, item.qty);
      } else {
        whereParts.push("json_type(product_stocks_json, ?) = 'integer'");
        whereBindings.push(path);
      }
    }
    const sql = "UPDATE menu_metadata SET product_stocks_json = json_set(product_stocks_json, " +
      setParts.join(", ") + "), updated_at = ? WHERE menu_id = 'shared' AND " + whereParts.join(" AND ");
    const result = await env.HISTORY_DB.prepare(sql)
      .bind(...setBindings, new Date().toISOString(), ...whereBindings)
      .run();
    if (!Number(result?.meta?.changes)) return null;
    return applicable;
  }

  const menu = await getSharedMenu(env);
  if (!menu) throw new Error("Menu storage is unavailable");
  const stocks = { ...(menu.productStocks || {}) };
  const applicable = entries.filter(item => Number.isInteger(stocks[item.productId]));
  if (delta < 0 && applicable.length !== entries.length) return null;
  if (!applicable.length) return [];
  for (const item of applicable) {
    if (delta < 0 && stocks[item.productId] < item.qty) return null;
  }
  for (const item of applicable) stocks[item.productId] += delta * item.qty;
  await saveSharedMenu(env, { ...menu, productStocks: stocks });
  return applicable;
}


async function saveOrderWithStockReservation(env, order, reservations, userId, idempotencyKey, stoplistProductIds = []) {
  if (!env.HISTORY_DB || !Array.isArray(reservations) || !Array.isArray(stoplistProductIds) || !stoplistProductIds.length) {
    throw new Error("Atomic order persistence requires D1 and checked product IDs.");
  }
  const entries = [];
  const quantities = new Map();
  for (const item of reservations) {
    const productId = String(item?.productId || "");
    const qty = Number(item?.qty);
    if (!/^\d+$/.test(productId) || !Number.isSafeInteger(qty) || qty < 1) {
      throw new Error("Invalid stock reservation quantity");
    }
    const combined = (quantities.get(productId) || 0) + qty;
    if (!Number.isSafeInteger(combined)) throw new Error("Invalid stock reservation quantity");
    quantities.set(productId, combined);
  }
  for (const [productId, qty] of quantities) entries.push({ productId, qty });
  const checks = [];
  const checkBindings = [];
  const stopChecks = [];
  const stopBindings = [];
  const nowMs = Date.now();
  for (const productId of [...new Set(stoplistProductIds.map(String))]) {
    if (!/^\d+$/.test(productId)) throw new Error("Invalid stop-list product ID");
    const path = '$."' + productId + '"';
    const untilPath = path + '.until';
    stopChecks.push("(json_type(stopped_products_json, ?) IS NULL OR (json_type(stopped_products_json, ?)='object' AND json_type(stopped_products_json, ?)='integer' AND CAST(json_extract(stopped_products_json, ?) AS INTEGER) <= ?))");
    stopBindings.push(path, path, untilPath, untilPath, nowMs);
  }
  const stoplistCheck = stopChecks.join(" AND ") || "1=1";
  const setParts = [];
  const setBindings = [];
  for (const item of entries) {
    const path = '$."' + item.productId + '"';
    checks.push("json_type(product_stocks_json, ?) = 'integer' AND CAST(json_extract(product_stocks_json, ?) AS INTEGER) >= ?");
    checkBindings.push(path, path, item.qty);
    setParts.push("?, CAST(CAST(json_extract(product_stocks_json, ?) AS INTEGER) - ? AS INTEGER)");
    setBindings.push(path, path, item.qty);
  }
  const stockCheck = checks.join(" AND ") || "1=1";
  const savedOrder = { ...order, _storageUpdatedAt: new Date().toISOString() };
  delete savedOrder.retentionMs;
  const serialized = JSON.stringify(savedOrder);
  const orderId = String(savedOrder.orderId);
  const telegramId = String(userId);
  const idempotencyKeyValue = String(idempotencyKey);
  const leaseUntil = Date.now() + 24 * 60 * 60 * 1000;

  // D1 batch is transactional: if any SQL statement fails, both stock changes
  // and order persistence roll back together. The 0 -> 2 -> 1 marker sequence
  // gates each step so insufficient stock cannot create an order.
  const statements = [
    env.HISTORY_DB.prepare(
      "UPDATE order_idempotency SET order_saved=2, lease_until=? WHERE telegram_id=? AND idempotency_key=? AND order_id=? " +
      "AND EXISTS (SELECT 1 FROM menu_metadata WHERE menu_id='shared' AND " + stockCheck + " AND " + stoplistCheck + ")"
    ).bind(leaseUntil, telegramId, idempotencyKeyValue, orderId, ...checkBindings, ...stopBindings)
  ];
  if (entries.length) {
    statements.push(env.HISTORY_DB.prepare(
      "UPDATE menu_metadata SET product_stocks_json=json_set(product_stocks_json, " + setParts.join(", ") + "), updated_at=? " +
      "WHERE menu_id='shared' AND EXISTS (SELECT 1 FROM order_idempotency WHERE telegram_id=? AND idempotency_key=? AND order_id=? AND order_saved=2) " +
      "AND " + stockCheck
    ).bind(...setBindings, new Date().toISOString(), telegramId, idempotencyKeyValue, orderId, ...checkBindings));
  }
  statements.push(
    env.HISTORY_DB.prepare(
      "UPDATE order_idempotency SET order_saved=1, lease_until=? WHERE telegram_id=? AND idempotency_key=? AND order_id=? AND order_saved=2"
    ).bind(leaseUntil, telegramId, idempotencyKeyValue, orderId),
    env.HISTORY_DB.prepare(
      "INSERT INTO orders (order_id, telegram_id, created_at, status, total, order_json, expires_at, pii_expires_at) " +
      "SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM order_idempotency WHERE telegram_id=? AND idempotency_key=? AND order_id=? AND order_saved=1)"
    ).bind(
      orderId, telegramId, String(savedOrder.createdAt || new Date().toISOString()),
      String(savedOrder.status || "pending"), Number(savedOrder.total) || 0, serialized,
      savedOrder.expiresAt ? String(savedOrder.expiresAt) : null,
      savedOrder.piiExpiresAt ? String(savedOrder.piiExpiresAt) : null,
      telegramId, idempotencyKeyValue, orderId
    )
  );
  const results = await env.HISTORY_DB.batch(statements);
  const changes = results.map(result => Number(result?.meta?.changes || 0));
  if (changes[0] === 0) return null;
  if (changes.some(value => value !== 1)) {
    throw new Error("Atomic order validation and persistence did not complete.");
  }
  return entries;
}

async function releaseCancelledOrderStock(env, order) {
  if (!order || order.status !== "cancelled" || order.stockReleased) return order;
  const reservations = Array.isArray(order.stockReservations) ? order.stockReservations : [];
  if (!reservations.length) return order;
  if (!env.HISTORY_DB) {
    const released = await adjustOrderStock(env, reservations, 1);
    if (released === null) throw new Error("Stock release rejected");
    const updated = { ...order, stockReleased: true };
    if (!(await saveOrder(env, updated, "cancelled"))) throw new Error("Could not persist stock release marker");
    return updated;
  }

  const quantities = new Map();
  for (const item of reservations) {
    const productId = String(item?.productId || "");
    const qty = Number(item?.qty);
    if (!/^\d+$/.test(productId) || !Number.isSafeInteger(qty) || qty < 1) {
      throw new Error("Invalid cancelled-order stock reservation");
    }
    const combined = (quantities.get(productId) || 0) + qty;
    if (!Number.isSafeInteger(combined)) throw new Error("Invalid cancelled-order stock quantity");
    quantities.set(productId, combined);
  }

  const stockRow = await env.HISTORY_DB.prepare(
    "SELECT product_stocks_json FROM menu_metadata WHERE menu_id='shared'"
  ).first();
  let stocks = {};
  try { stocks = JSON.parse(stockRow?.product_stocks_json || "{}"); } catch {}
  const applicable = [...quantities].filter(([productId]) => Number.isInteger(stocks[productId]));
  const updated = {
    ...order,
    stockReleased: true,
    ...(applicable.length !== quantities.size
      ? { stockReleaseSkippedProductIds: [...quantities.keys()].filter(id => !Number.isInteger(stocks[id])) }
      : {})
  };
  if (!applicable.length) {
    if (!(await saveOrder(env, updated, "cancelled"))) throw new Error("Could not persist cancelled-order stock release marker");
    return updated;
  }

  const token = new Date().toISOString();
  const setParts = [];
  const setBindings = [];
  const whereParts = [];
  const whereBindings = [];
  for (const [productId, qty] of applicable) {
    const path = '$."' + productId + '"';
    setParts.push("?, CAST(CAST(json_extract(product_stocks_json, ?) AS INTEGER) + ? AS INTEGER)");
    setBindings.push(path, path, qty);
    whereParts.push("json_type(product_stocks_json, ?) = 'integer'");
    whereBindings.push(path);
  }
  const savedOrder = { ...updated, _storageUpdatedAt: token };
  delete savedOrder.retentionMs;
  const serialized = JSON.stringify(savedOrder);
  const statements = [
    env.HISTORY_DB.prepare(
      "UPDATE menu_metadata SET product_stocks_json=json_set(product_stocks_json, " +
      setParts.join(", ") + "), updated_at=? WHERE menu_id='shared' AND " +
      whereParts.join(" AND ") +
      " AND EXISTS (SELECT 1 FROM orders WHERE order_id=? AND status='cancelled' " +
      "AND COALESCE(json_extract(order_json,'$.stockReleased'),0)=0)"
    ).bind(...setBindings, token, ...whereBindings, String(order.orderId)),
    env.HISTORY_DB.prepare(
      "UPDATE orders SET telegram_id=?, created_at=?, status='cancelled', total=?, order_json=?, expires_at=?, pii_expires_at=? " +
      "WHERE order_id=? AND status='cancelled' AND COALESCE(json_extract(order_json,'$.stockReleased'),0)=0 " +
      "AND EXISTS (SELECT 1 FROM menu_metadata WHERE menu_id='shared' AND updated_at=?)"
    ).bind(
      String(savedOrder.telegramId || ""), String(savedOrder.createdAt || new Date().toISOString()),
      Number(savedOrder.total) || 0, serialized,
      savedOrder.expiresAt ? String(savedOrder.expiresAt) : null,
      savedOrder.piiExpiresAt ? String(savedOrder.piiExpiresAt) : null,
      String(order.orderId), token
    )
  ];
  const results = await env.HISTORY_DB.batch(statements);
  const changes = results.map(result => Number(result?.meta?.changes || 0));
  if (changes[0] === 0 && changes[1] === 0) {
    const latest = await getOrder(env, String(order.orderId), true);
    if (latest?.stockReleased) return latest;
    throw new Error("Cancelled-order stock release could not be claimed");
  }
  if (changes[0] !== 1 || changes[1] !== 1) {
    throw new Error("Atomic cancelled-order stock release did not complete consistently");
  }
  return savedOrder;
}

async function updateOrderStatus(env, orderId, nextStatus, sourceMessageTarget = null) {
  const allowedStatuses = ["pending", "accepted", "preparing", "ready", "courier", "completed", "cancelled"];
  if (!allowedStatuses.includes(nextStatus)) return { ok: false, error: "Неизвестный статус заказа." };
  const key = "order:" + orderId;
  let order = await getOrder(env, orderId, true);
  if (!order) return { ok: false, notFound: true, error: "Заказ не найден." };
  const current = order.status || "pending";
  const transitions = {
    pending: ["accepted", "cancelled"],
    accepted: ["preparing", "cancelled"],
    preparing: ["ready", "cancelled"],
    ready: order.mode === "delivery" ? ["courier", "cancelled"] : ["completed", "cancelled"],
    courier: order.mode === "delivery" ? ["completed", "cancelled"] : [],
    completed: [],
    cancelled: []
  };
  if (current === nextStatus) {
    if (nextStatus === "cancelled" && !order.stockReleased &&
        Array.isArray(order.stockReservations) && order.stockReservations.length) {
      try {
        const repaired = await releaseCancelledOrderStock(env, order);
        return { ok: true, order: repaired, stockReleaseRecovered: true };
      } catch (error) {
        console.error("BROASTED cancelled-order stock recovery deferred:", String(error?.message || error).slice(0, 180));
        return { ok: false, error: "Отмена уже сохранена. Возврат остатков будет автоматически повторён." };
      }
    }
    return { ok: true, order };
  }
  if (!(transitions[current] || []).includes(nextStatus)) {
    return { ok: false, error: "Недопустимый переход статуса: " + current + " → " + nextStatus };
  }
  const now = new Date().toISOString();
  order.status = nextStatus;
  order.statusUpdatedAt = now;
  if (["completed", "cancelled"].includes(nextStatus) && !order.piiExpiresAt) {
    order.piiExpiresAt = new Date(Date.parse(now) + 24 * 60 * 60 * 1000).toISOString();
  }
  if (!Array.isArray(order.statusHistory)) order.statusHistory = [];
  order.statusHistory.push({ status: nextStatus, at: now });
  const timestampFields = {
    accepted: "acceptedAt",
    preparing: "preparingAt",
    ready: "readyAt",
    courier: "courierAt",
    completed: "completedAt",
    cancelled: "cancelledAt"
  };
  if (timestampFields[nextStatus]) order[timestampFields[nextStatus]] = now;
  // Remember the exact Telegram message whose button was pressed, including reminder messages.
  if (sourceMessageTarget?.chatId && sourceMessageTarget?.messageId) {
    if (!Array.isArray(order.messageTargets)) order.messageTargets = [];
    const exists = order.messageTargets.some(target =>
      String(target.chatId) === String(sourceMessageTarget.chatId) &&
      String(target.messageId) === String(sourceMessageTarget.messageId)
    );
    if (!exists) order.messageTargets.push({
      chatId: String(sourceMessageTarget.chatId),
      messageId: sourceMessageTarget.messageId
    });
  }
  if (nextStatus === "accepted" && !env.HISTORY_DB) {
    // KV marker is only needed by the legacy KV-only fallback.
    try {
      await env.PHONE_BOOK.put("accepted:" + orderId, JSON.stringify({ acceptedAt: now }), { expirationTtl: 24 * 60 * 60 });
    } catch (error) {
      console.warn("BROASTED accepted marker skipped:", String(error?.name || "Error"));
    }
  }
  let statusSaved = false;
  try {
    if (nextStatus === "cancelled" && Array.isArray(order.stockReservations) && order.stockReservations.length && env.HISTORY_DB) {
      statusSaved = await saveOrder(env, order, current);
      if (statusSaved) order = await releaseCancelledOrderStock(env, order);
    } else {
      statusSaved = await saveOrder(env, order, current);
      if (statusSaved && nextStatus === "cancelled" && !order.stockReleased &&
          Array.isArray(order.stockReservations) && order.stockReservations.length) {
        order = await releaseCancelledOrderStock(env, order);
      }
    }
  } catch (error) {
    console.error("BROASTED order status/stock update failed:", String(error?.message || error).slice(0, 180));
    if (nextStatus === "cancelled" && statusSaved) {
      return { ok: false, error: "Отмена уже сохранена. Возврат остатков будет автоматически повторён." };
    }
  }
  if (!statusSaved) return { ok: false, conflict: true, error: "Статус заказа уже изменился. Обновите список заказов." };
  let archiveConfirmed = false;
  const customerNotificationsDelivered = await notifyCustomerStatus(env, order);
  const adminMessageDelivered = await updateTelegramOrderMessages(env, order);
  if (["completed", "cancelled"].includes(nextStatus)) {
    // Push a fresh Excel snapshot immediately when an order reaches a terminal status.
    // Keep the 15-minute scheduled sync as a retry/fallback if Drive is temporarily unavailable.
    if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.PHONE_BOOK && env.HISTORY_DB) {
      try {
        const refreshToken = await env.PHONE_BOOK.get("google-drive:refresh-token");
        if (refreshToken) {
          const archiveResult = await googleDriveArchiveOrders(env, [order]);
          archiveConfirmed = archiveResult.confirmedOrderIds.includes(String(order.orderId));
          await env.PHONE_BOOK.put("google-drive:last-sync-at", String(Date.now()), { expirationTtl: 86400 });
          await env.PHONE_BOOK.put("google-drive:last-sync-success", JSON.stringify({
            at: new Date().toISOString(), orders: archiveResult.orders, rows: archiveResult.rows,
            trigger: "order-" + nextStatus
          }), { expirationTtl: 60 * 60 * 24 * 30 });
        }
      } catch (error) {
        console.error("BROASTED immediate Google Drive archive failed:", String(error?.message || error).slice(0, 180));
      }
    }
    if (order.telegramId) {
      try { await purgeExpiredCustomerPersonalData(env, String(order.telegramId), now); }
      catch (error) { console.error("BROASTED expired customer data cleanup failed:", String(error?.message || error).slice(0, 180)); }
    }
    if (archiveConfirmed && adminMessageDelivered && customerNotificationsDelivered) {
      try { await deleteFinishedOrder(env, order); }
      catch (error) { console.error("BROASTED finished order cleanup deferred:", String(error?.message || error).slice(0, 180)); }
    }
  }
  return { ok: true, order };
}

async function getAdminChatIds(env) {
  const ids = new Set([String(env.ADMIN_CHAT_ID || "")].filter(Boolean));
  if (!env.HISTORY_DB) return await filterMutedAdminIds(env, [...ids]);
  try {
    await ensureAdminTelegramSchema(env);
    const admins = await env.HISTORY_DB.prepare("SELECT telegram_id FROM admin_telegram_ids").all();
    for (const row of admins.results || []) if (row.telegram_id) ids.add(String(row.telegram_id));
  } catch (error) {
    console.error("BROASTED Telegram ID admin recipient lookup failed:", String(error?.message || error));
  }
  return await filterMutedAdminIds(env, [...ids]);
}

async function filterMutedAdminIds(env, ids) {
  if (!env.HISTORY_DB) return ids;
  try {
    await env.HISTORY_DB.prepare("CREATE TABLE IF NOT EXISTS admin_notification_mutes (telegram_id TEXT PRIMARY KEY, muted_at TEXT NOT NULL, reason TEXT)").run();
    const result = await env.HISTORY_DB.prepare("SELECT telegram_id FROM admin_notification_mutes").all();
    const muted = new Set((result.results || []).map(row => String(row.telegram_id)));
    return ids.filter(id => !muted.has(String(id)));
  } catch (error) {
    console.error("BROASTED admin notification mute lookup failed:", String(error?.message || error));
    // Fail closed: only the owner receives notifications if mute status cannot be checked.
    return ids.filter(id => id === String(env.ADMIN_CHAT_ID || ""));
  }
}

function normalizeAdminPhone(value) { return String(value || "").replace(/\D/g, "").slice(0, 15); }

async function notifyAdminAccess(env, telegramId, digits) {
  if (!telegramId || !digits) return false;
  if (env.HISTORY_DB) {
    try {
      const muted = await env.HISTORY_DB.prepare("SELECT telegram_id FROM admin_notification_mutes WHERE telegram_id = ?").bind(String(telegramId)).first();
      if (muted) return false;
    } catch {}
  }
  const markerKey = "admin-notified:" + digits;
  try {
    const previous = await env.PHONE_BOOK.get(markerKey, "json");
    if (previous?.telegramId === String(telegramId)) return true;
  } catch (error) {
    console.warn("BROASTED admin notification marker read skipped:", String(error?.name || "Error"));
  }
  const miniAppUrl = String(env.MINI_APP_URL || "https://j86dkqg8nm-lab.github.io/broasted-miniapp/").trim();
  try {
    await telegramCall(env, "sendMessage", {
      chat_id: telegramId,
      text: "🔐 Вам предоставлен доступ к панели администратора BROASTED. Теперь вы можете открывать приложение и управлять заказами.",
      reply_markup: {
        inline_keyboard: [[{ text: "Открыть панель BROASTED", web_app: { url: miniAppUrl } }]]
      }
    });
    try {
      await env.PHONE_BOOK.put(markerKey, JSON.stringify({
        telegramId: String(telegramId),
        notifiedAt: new Date().toISOString()
      }));
    } catch (error) {
      console.warn("BROASTED admin notification marker write skipped:", String(error?.name || "Error"));
    }
    return true;
  } catch (error) {
    console.warn("BROASTED admin access notification failed:", String(error?.name || "Error"));
    return false;
  }
}

async function ensureAdminTelegramSchema(env) {
  if (!env.HISTORY_DB) return false;
  await env.HISTORY_DB.prepare(
    "CREATE TABLE IF NOT EXISTS admin_telegram_ids (telegram_id TEXT PRIMARY KEY, added_at TEXT NOT NULL, added_by TEXT, role TEXT NOT NULL DEFAULT 'admin')"
  ).run();
  const adminColumns = await env.HISTORY_DB.prepare("PRAGMA table_info(admin_telegram_ids)").all();
  if (!(adminColumns.results || []).some(column => String(column.name) === "role")) {
    try {
      await env.HISTORY_DB.prepare("ALTER TABLE admin_telegram_ids ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'").run();
    } catch (error) {
      if (!/duplicate column/i.test(String(error?.message || error))) throw error;
    }
  }
  await env.HISTORY_DB.prepare(
    "CREATE TABLE IF NOT EXISTS admin_telegram_labels (telegram_id TEXT PRIMARY KEY, label TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT)"
  ).run();
  return true;
}

async function getAdminAccess(user, env) {
  if (!user?.id) return { allowed: false, owner: false, telegramId: null };
  const telegramId = String(user.id);
  if (telegramId === String(env.ADMIN_CHAT_ID)) return { allowed: true, owner: true, telegramId };
  if (!env.HISTORY_DB) return { allowed: false, owner: false, telegramId: null };
  await ensureAdminTelegramSchema(env);
  const row = await env.HISTORY_DB.prepare(
    "SELECT telegram_id, COALESCE(role, 'admin') AS role FROM admin_telegram_ids WHERE telegram_id = ?"
  ).bind(telegramId).first();
  return { allowed: Boolean(row), owner: false, role: row ? row.role : null, telegramId: row ? telegramId : null };
}


async function ensureSharedMenuSchema(env) {
  await env.HISTORY_DB.prepare(
    "CREATE TABLE IF NOT EXISTS menu_products (product_id TEXT PRIMARY KEY, sort_order INTEGER NOT NULL, product_json TEXT NOT NULL)"
  ).run();
  await env.HISTORY_DB.prepare(
    "CREATE TABLE IF NOT EXISTS menu_metadata (menu_id TEXT PRIMARY KEY, categories_json TEXT NOT NULL, product_stocks_json TEXT NOT NULL, updated_at TEXT NOT NULL)"
  ).run();
  await env.HISTORY_DB.prepare(
    "CREATE TABLE IF NOT EXISTS menu_schema_migrations (migration_key TEXT PRIMARY KEY, completed_at TEXT NOT NULL)"
  ).run();

  // Keep the schema check independent from the data-migration marker. A prior
  // interrupted deployment must never leave the column missing permanently.
  const columns = await env.HISTORY_DB.prepare("PRAGMA table_info(menu_metadata)").all();
  if (!(columns.results || []).some(column => String(column.name) === "stopped_products_json")) {
    try {
      await env.HISTORY_DB.prepare("ALTER TABLE menu_metadata ADD COLUMN stopped_products_json TEXT NOT NULL DEFAULT '{}'").run();
    } catch (error) {
      if (!/duplicate column/i.test(String(error?.message || error))) throw error;
    }
  }

  const migrationKey = "stoplist-d1-v1";
  const existingMigration = await env.HISTORY_DB.prepare(
    "SELECT migration_key FROM menu_schema_migrations WHERE migration_key=?"
  ).bind(migrationKey).first();
  if (!existingMigration) {
    // Do not complete the migration until the shared menu row exists. This
    // lets a later menu initialization retry the legacy KV import safely.
    const sharedMenu = await env.HISTORY_DB.prepare(
      "SELECT menu_id FROM menu_metadata WHERE menu_id='shared'"
    ).first();
    if (sharedMenu) {
      // A KV read failure must abort migration rather than silently importing
      // an empty stop-list and permanently losing the legacy data.
      const legacyValue = await env.PHONE_BOOK.get("shared:stoplist", "json");
      const legacyStoplist = legacyValue && typeof legacyValue === "object" && !Array.isArray(legacyValue)
        ? legacyValue
        : {};
      const migrationToken = crypto.randomUUID();
      await env.HISTORY_DB.batch([
        env.HISTORY_DB.prepare(
          "UPDATE menu_metadata SET stopped_products_json=? WHERE menu_id='shared' " +
          "AND NOT EXISTS (SELECT 1 FROM menu_schema_migrations WHERE migration_key=?)"
        ).bind(JSON.stringify(legacyStoplist), migrationKey),
        env.HISTORY_DB.prepare(
          "INSERT OR IGNORE INTO menu_schema_migrations (migration_key, completed_at) " +
          "SELECT ?, ? WHERE EXISTS (SELECT 1 FROM menu_metadata WHERE menu_id='shared')"
        ).bind(migrationKey, migrationToken)
      ]);
    }
  }

  await env.HISTORY_DB.prepare(
    "CREATE TABLE IF NOT EXISTS menu_product_images (product_id TEXT PRIMARY KEY, image_data TEXT NOT NULL, content_type TEXT NOT NULL, updated_at TEXT NOT NULL)"
  ).run();
}

async function saveSharedMenu(env, menu, options = {}) {
  const incoming = Array.isArray(menu?.products) ? menu.products : [];
  const categories = Array.isArray(menu?.categories) ? menu.categories : [];
  const productStocks = menu?.productStocks && typeof menu.productStocks === "object" ? menu.productStocks : {};
  const updatedAt = new Date().toISOString();
  const cleanProducts = incoming.map(source => {
    const clean = { ...(source || {}) };
    const image = typeof clean.image === "string" && /^\/api\/menu-image\/[A-Za-z0-9_-]+(?:\?.*)?$/.test(clean.image) ? clean.image : "";
    delete clean.image;
    if (image) clean.image = image;
    return clean;
  });

  if (!env.HISTORY_DB) {
    const value = { products: cleanProducts, categories, productStocks, updatedAt };
    await env.PHONE_BOOK.put("shared:menu", JSON.stringify(value));
    return value;
  }

  await ensureSharedMenuSchema(env);
  const statements = [env.HISTORY_DB.prepare("DELETE FROM menu_products")];
  for (let i = 0; i < cleanProducts.length; i++) {
    const product = cleanProducts[i];
    const id = String(product.id);
    const clean = { ...product };
    delete clean.image;
    const productJson = JSON.stringify(clean);
    if (new TextEncoder().encode(productJson).length > 1900000) {
      throw new Error("Данные одного товара превышают допустимый размер D1.");
    }
    statements.push(env.HISTORY_DB.prepare(
      "INSERT INTO menu_products (product_id, sort_order, product_json) VALUES (?, ?, ?)"
    ).bind(id, i, productJson));
  }
  statements.push(env.HISTORY_DB.prepare(
    "INSERT INTO menu_metadata (menu_id, categories_json, product_stocks_json, updated_at) VALUES ('shared', ?, ?, ?) " +
    (options.preserveProductStocks
      ? "ON CONFLICT(menu_id) DO UPDATE SET categories_json=excluded.categories_json, product_stocks_json=menu_metadata.product_stocks_json, updated_at=excluded.updated_at"
      : "ON CONFLICT(menu_id) DO UPDATE SET categories_json=excluded.categories_json, product_stocks_json=excluded.product_stocks_json, updated_at=excluded.updated_at")
  ).bind(JSON.stringify(categories), JSON.stringify(productStocks), updatedAt));
  await env.HISTORY_DB.batch(statements);
  return { products: cleanProducts, categories, productStocks, updatedAt };
}
async function getSharedMenu(env) {
  if (!env.HISTORY_DB) return await env.PHONE_BOOK.get("shared:menu", "json");
  await ensureSharedMenuSchema(env);
  const [meta, rows, images, kvImagesUpdatedAt] = await Promise.all([
    env.HISTORY_DB.prepare("SELECT categories_json, product_stocks_json, stopped_products_json, updated_at FROM menu_metadata WHERE menu_id = 'shared'").first(),
    env.HISTORY_DB.prepare("SELECT product_json FROM menu_products ORDER BY sort_order ASC").all(),
    env.HISTORY_DB.prepare("SELECT product_id, updated_at FROM menu_product_images").all(),
    env.PHONE_BOOK.get("shared:images-updated-at")
  ]);
  if (meta) {
    let products = (rows.results || []).map(row => JSON.parse(row.product_json));
    if (products.some(product => typeof product.image === "string" && product.image.startsWith("data:image/"))) {
      for (const product of products) {
        if (typeof product.image === "string" && product.image.startsWith("data:image/")) {
          await env.PHONE_BOOK.put("menu-image:" + String(product.id), product.image);
        }
      }
      await saveSharedMenu(env, {
        products: products.map(product => ({ ...product, image: product.image ? "/api/menu-image/" + String(product.id) : "" })),
        categories: JSON.parse(meta.categories_json || "[]"),
        productStocks: JSON.parse(meta.product_stocks_json || "{}")
      });
      return getSharedMenu(env);
    }
    const imageRowsById = new Map((images.results || []).map(row => [String(row.product_id), row]));
    const dbImageTimes = (images.results || []).map(row => String(row.updated_at || "")).sort();
    products = await Promise.all(products.map(async product => {
      const id = String(product.id);
      const imageRow = imageRowsById.get(id);
      // D1 is the primary image index. Probe KV only for a product missing from
      // D1, preserving the legacy fallback without consuming KV.list quota.
      let legacyKvImage = false;
      if (!imageRow && env.PHONE_BOOK) {
        try { legacyKvImage = Boolean(await env.PHONE_BOOK.get("menu-image:" + id)); }
        catch (error) {
          console.warn("BROASTED legacy menu image lookup unavailable:", String(error?.message || error).slice(0, 120));
        }
      }
      return {
        ...product,
        image: Boolean(imageRow || legacyKvImage),
        imageVersion: imageRow?.updated_at || kvImagesUpdatedAt || meta.updated_at || "1"
      };
    }));
    const imagesUpdatedAt = [dbImageTimes[dbImageTimes.length - 1] || "1", kvImagesUpdatedAt || "1"].sort().at(-1);
    return {
      products,
      categories: JSON.parse(meta.categories_json || "[]"),
      productStocks: JSON.parse(meta.product_stocks_json || "{}"),
      updatedAt: meta.updated_at || null,
      imagesUpdatedAt
    };
  }
  const legacyMenu = await env.PHONE_BOOK.get("shared:menu", "json");
  if (!legacyMenu) return null;
  for (const product of legacyMenu.products || []) {
    if (typeof product.image === "string" && product.image.startsWith("data:image/")) {
      await env.PHONE_BOOK.put("menu-image:" + String(product.id), product.image);
    }
  }
  await saveSharedMenu(env, {
    ...legacyMenu,
    products: (legacyMenu.products || []).map(product => ({
      ...product,
      image: product.image ? "/api/menu-image/" + String(product.id) : ""
    }))
  });
  return getSharedMenu(env);
}
async function handleAdminApi(request, env, pathname) {
  const parsedBody = await readJsonBodyLimited(request, MAX_ADMIN_REQUEST_BYTES);
  if (!parsedBody.ok) return {
    status: parsedBody.tooLarge ? 413 : 400,
    data: { ok: false, error: parsedBody.tooLarge ? "Запрос администратора слишком большой." : "Некорректный запрос" }
  };
  const body = parsedBody.value;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { status: 400, data: { ok: false, error: "Некорректный запрос" } };
  }
  const user = await verifyTelegramInitData(body.initData, env.BOT_TOKEN);
  const access = await getAdminAccess(user, env);
  if (pathname === "/api/admin/access") {
    if (!access.allowed) return { status: 403, data: { ok: false, error: "Доступ к панели не предоставлен." } };
    return { status: 200, data: { ok: true, allowed: true, owner: access.owner, telegramId: access.telegramId, role: access.owner ? "owner" : (access.role || "admin"), phone: access.phone } };
  }
  if (!access.allowed) return { status: 403, data: { ok: false, error: "Доступ к панели не предоставлен. Обратитесь к владельцу." } };
  const sellerAllowedPaths = ["/api/admin/orders", "/api/admin/order", "/api/admin/status", "/api/admin/stoplist", "/api/admin/stock"];
  if (!access.owner && access.role === "seller" && !sellerAllowedPaths.includes(pathname)) {
    return { status: 403, data: { ok: false, error: "У продавца нет прав для этого действия." } };
  }
  if (pathname === "/api/admin/google-drive/connect") {
    if (!access.owner) return {status:403,data:{ok:false,error:"Только владелец может подключить Google Drive."}};
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return {status:503,data:{ok:false,error:"OAuth Google не настроен."}};
    if (!env.HISTORY_DB) return {status:503,data:{ok:false,error:"База данных недоступна для авторизации Google."}};
    const state=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("");
    await env.HISTORY_DB.prepare("CREATE TABLE IF NOT EXISTS google_drive_oauth (key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL, expires_at INTEGER)").run();
    await env.HISTORY_DB.prepare("INSERT OR REPLACE INTO google_drive_oauth (key,value_json,expires_at) VALUES (?, ?, ?)")
      .bind("state:"+state,JSON.stringify(String(user.id)),Date.now()+10*60*1000).run();
    const redirectUri="https://broasted-orders-api.j86dkqg8nm.workers.dev/api/google-drive/callback";
    const params=new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID,redirect_uri:redirectUri,response_type:"code",
      scope:"https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/spreadsheets",access_type:"offline",prompt:"consent",state});
    return {status:200,data:{ok:true,authUrl:"https://accounts.google.com/o/oauth2/v2/auth?"+params.toString()}};
  }
  if (pathname === "/api/admin/google-drive/list-folder") {
    if (!access.owner) return {status:403,data:{ok:false,error:"Просмотр папки Google Drive доступен только владельцу."}};
    try {
      const folderId = String(body.folderId || "");
      return {status:200,data:{ok:true,...await googleDriveListFolder(env, folderId)}};
    } catch(error) {
      console.error("Google Drive folder listing failed:",String(error?.message||error).slice(0,240));
      return {status:503,data:{ok:false,error:String(error?.message||"Не удалось прочитать папку Google Drive").slice(0,240)}};
    }
  }
  if (pathname === "/api/admin/google-drive/inspect-gar-headers") {
    if (!access.owner) return {status:403,data:{ok:false,error:"Диагностика ГАР доступна только владельцу."}};
    try {
      const folderId = String(body.folderId || "");
      return {status:200,data:{ok:true,...await googleDriveInspectGarHeaders(env, folderId)}};
    } catch(error) {
      console.error("GAR header inspection failed:",String(error?.message||error).slice(0,240));
      return {status:503,data:{ok:false,error:String(error?.message||"Не удалось прочитать структуру ГАР").slice(0,240)}};
    }
  }
  if (pathname === "/api/admin/google-drive/gar-spb") {
    if (!access.owner) return {status:403,data:{ok:false,error:"Загрузка архива ФИАС доступна только владельцу."}};
    try { return {status:200,data:{ok:true,...await googleDriveUploadSaintPetersburgGar(env)}}; }
    catch(error) { console.error("GAR Saint Petersburg upload failed:",String(error?.message||error).slice(0,240)); return {status:503,data:{ok:false,error:String(error?.message||"Ошибка загрузки ГАР").slice(0,240)}}; }
  }
  if (pathname === "/api/admin/google-drive/archive") {
    if (!access.owner) return {status:403,data:{ok:false,error:"Только владелец может обновлять архив."}};
    try { return {status:200,data:{ok:true,...await googleDriveArchiveOrders(env)}}; }
    catch(error) { console.error("Google Drive archive failed:",String(error?.message||error).slice(0,180)); return {status:503,data:{ok:false,error:String(error?.message||"Ошибка архива").slice(0,180)}}; }
  }
  if (pathname === "/api/admin/google-drive/source-backup") {
    if (!access.owner) return {status:403,data:{ok:false,error:"Резервная копия исходников доступна только владельцу."}};
    try { return {status:200,data:{ok:true,...await googleDriveSourceBackup(env)}}; }
    catch(error) { console.error("Google Drive source backup failed:",String(error?.message||error).slice(0,180)); return {status:503,data:{ok:false,error:String(error?.message||"Ошибка резервного копирования").slice(0,180)}}; }
  }
  if (pathname === "/api/admin/export") {
    // Full data export is owner-only. Customer-identifying data is deliberately excluded.
    if (!access.owner) return { status: 403, data: { ok: false, error: "Экспорт доступен только владельцу проекта." } };
    if (!env.HISTORY_DB) return { status: 503, data: { ok: false, error: "Основная база данных недоступна для экспорта." } };
    try {
      const [menu, settingsResult, orderResult, imageResult, customerResult, staffResult] = await Promise.all([
        getSharedMenu(env),
        env.HISTORY_DB.prepare("SELECT setting_key, value_json, updated_at FROM app_settings WHERE setting_key IN ('work_mode', 'delivery_zones') ORDER BY setting_key").all(),
        env.HISTORY_DB.prepare("SELECT order_json FROM orders ORDER BY created_at DESC LIMIT 1000").all(),
        env.HISTORY_DB.prepare("SELECT product_id, image_data, content_type, updated_at FROM menu_product_images ORDER BY product_id").all(),
        env.HISTORY_DB.prepare("SELECT COUNT(*) AS count FROM customer_profiles WHERE deleted_at IS NULL").first(),
        env.HISTORY_DB.prepare("SELECT COUNT(*) AS count FROM admin_telegram_ids").first()
      ]);
      const rawOrders = (orderResult.results || []).map(row => {
        try { return JSON.parse(row.order_json || "{}"); } catch { return null; }
      }).filter(Boolean);
      if (env.PHONE_BOOK) {
        try {
          const fallback = await env.PHONE_BOOK.list({ prefix: "order-fallback:", limit: 1000 });
          const known = new Set(rawOrders.map(order => String(order.orderId || "")));
          for (const entry of fallback.keys || []) {
            const order = await env.PHONE_BOOK.get(entry.name, "json");
            if (order && order.orderId && !known.has(String(order.orderId))) rawOrders.push(order);
          }
        } catch (error) {
          console.warn("BROASTED export fallback order lookup unavailable:", String(error?.message || error).slice(0, 160));
        }
      }
      const orders = rawOrders.slice(0, 1000).map(order => ({
        orderId: String(order.orderId || ""),
        createdAt: order.createdAt || null,
        status: String(order.status || "unknown"),
        total: Number(order.total) || 0,
        mode: order.mode === "delivery" ? "delivery" : "pickup",
        pickupTime: String(order.pickupTime || "ASAP"),
        paymentMode: String(order.paymentMode || "demo"),
        paymentStatus: String(order.paymentStatus || "demo_paid"),
        items: (Array.isArray(order.items) ? order.items : []).map(item => ({
          id: String(item.id || ""),
          name: String(item.name || ""),
          price: Number(item.price) || 0,
          qty: Number(item.qty) || 0
        }))
      }));
      const settings = (settingsResult.results || []).map(row => {
        let value = null;
        try { value = JSON.parse(row.value_json || "null"); } catch {}
        return { key: row.setting_key, value, updatedAt: row.updated_at || null };
      });
      const products = (menu?.products || []).map(product => ({
        id: String(product.id || ""), category: String(product.c || ""),
        name: String(product.n || ""), description: String(product.d || ""),
        price: Number(product.p) || 0, composition: String(product.composition || ""),
        kbju: String(product.kbju || ""), weight: String(product.w || ""),
        weightUnit: String(product.wu || "г")
      }));
      let stopList = {};
      if (env.HISTORY_DB) {
        const stopRow = await env.HISTORY_DB.prepare("SELECT stopped_products_json FROM menu_metadata WHERE menu_id='shared'").first();
        try { stopList = JSON.parse(stopRow?.stopped_products_json || "{}"); } catch {}
      } else if (env.PHONE_BOOK) {
        stopList = await env.PHONE_BOOK.get("shared:stoplist", "json").catch(() => ({})) || {};
      }
      const exportData = {
        format: "BROASTED_EXPORT",
        schemaVersion: 1,
        exportedAt: new Date().toISOString(),
        privacy: { personalCustomerDataIncluded: false, note: "Имена, телефоны, Telegram ID, адреса и комментарии покупателей исключены." },
        menu: { categories: Array.isArray(menu?.categories) ? menu.categories : [], products, productStocks: menu?.productStocks || {} },
        productImages: (imageResult.results || []).map(row => ({
          productId: String(row.product_id), data: String(row.image_data || ""),
          contentType: String(row.content_type || "image/webp"), updatedAt: row.updated_at || null
        })),
        settings,
        stopList: stopList && typeof stopList === "object" ? stopList : {},
        orders,
        statistics: {
          orders: orders.length,
          customersWithProfiles: Number(customerResult?.count) || 0,
          staffAccounts: Number(staffResult?.count) || 0,
          orderTotalsByStatus: orders.reduce((acc, order) => { acc[order.status] = (acc[order.status] || 0) + 1; return acc; }, {})
        }
      };
      return { status: 200, data: { ok: true, export: exportData } };
    } catch (error) {
      console.error("BROASTED owner export failed:", String(error?.message || error).slice(0, 200));
      return { status: 503, data: { ok: false, error: "Не удалось подготовить экспорт. Повторите попытку позже." } };
    }
  }
  if (pathname === "/api/admin/delivery-zones") {
    const zones = Array.isArray(body.zones) ? body.zones : [];
    if (zones.length > 50) return { status: 400, data: { ok: false, error: "Можно сохранить не более 50 зон." } };
    for (const zone of zones) {
      const geometry = zone?.geometry || zone;
      if (!zone || typeof zone.name !== "string" || !zone.name.trim() ||
          !isValidDeliveryGeometry(geometry)) {
        return { status: 400, data: { ok: false, error: "Каждая зона должна иметь название и корректный GeoJSON-полигон." } };
      }
    }
    if (!env.HISTORY_DB) return { status: 503, data: { ok: false, error: "Основная база данных недоступна." } };
    const updatedAt = new Date().toISOString();
    const value = { zones, updatedAt, updatedBy: String(user.id) };
    await env.HISTORY_DB.prepare(
      "INSERT INTO app_settings (setting_key, value_json, updated_at) VALUES ('delivery_zones', ?, ?) ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
    ).bind(JSON.stringify(value), updatedAt).run();
    return { status: 200, data: { ok: true, count: zones.length, updatedAt } };
  }
  if (pathname === "/api/admin/work-mode") {
    const mode = String(body.mode || "");
    if (!["auto", "open", "closed"].includes(mode)) return { status: 400, data: { ok: false, error: "Некорректный режим работы." } };
    const value = { mode, updatedAt: new Date().toISOString(), updatedBy: String(user.id) };
    if (!env.HISTORY_DB) throw new Error("HISTORY_DB binding is unavailable");
    await env.HISTORY_DB.prepare(
      "INSERT INTO app_settings (setting_key, value_json, updated_at) VALUES ('work_mode', ?, ?) ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
    ).bind(JSON.stringify(value), value.updatedAt).run();
    return { status: 200, data: { ok: true, workMode: mode, updatedAt: value.updatedAt } };
  }
  if (pathname === "/api/admin/contacts") {
    if (!access.allowed || (!access.owner && access.role !== "admin")) return { status: 403, data: { ok: false, error: "Управлять персоналом могут только владелец и администраторы." } };
    const hasD1 = await ensureAdminTelegramSchema(env);
    if (!hasD1) return { status: 503, data: { ok: false, error: "База списка администраторов недоступна." } };
    if (body.action === "add") {
      if (!access.owner && access.role !== "admin") return { status: 403, data: { ok: false, error: "Добавлять сотрудников могут только владелец и администраторы." } };
      const telegramId = String(body.telegramId || "").trim();
      if (!/^\d{5,20}$/.test(telegramId)) return { status: 400, data: { ok: false, error: "Введите корректный Telegram ID." } };
      if (telegramId === String(env.ADMIN_CHAT_ID || "")) return { status: 400, data: { ok: false, error: "Владелец уже имеет полный доступ." } };
      const role = body.role === "seller" ? "seller" : "admin";
      await env.HISTORY_DB.prepare(
        "INSERT INTO admin_telegram_ids (telegram_id, added_at, added_by, role) VALUES (?, ?, ?, ?) ON CONFLICT(telegram_id) DO UPDATE SET role = excluded.role"
      ).bind(telegramId, new Date().toISOString(), String(user.id), role).run();
      const label = (access.owner || access.role === "admin") ? String(body.label || "").trim().slice(0, 40) : "";
      if (label) await env.HISTORY_DB.prepare(
        "INSERT INTO admin_telegram_labels (telegram_id, label, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(telegram_id) DO UPDATE SET label = excluded.label, updated_at = excluded.updated_at, updated_by = excluded.updated_by"
      ).bind(telegramId, label, new Date().toISOString(), String(user.id)).run();
    } else if (body.action === "role") {
      if (!access.owner && access.role !== "admin") return { status: 403, data: { ok: false, error: "Менять должности могут только владелец и администраторы." } };
      const telegramId = String(body.telegramId || "").trim();
      const role = body.role === "seller" ? "seller" : body.role === "admin" ? "admin" : "";
      if (!/^\d{5,20}$/.test(telegramId) || !role) return { status: 400, data: { ok: false, error: "Некорректная роль или Telegram ID." } };
      if (telegramId === String(user.id)) return { status: 403, data: { ok: false, error: "Нельзя менять собственную должность. Попросите другого администратора." } };
      const exists = await env.HISTORY_DB.prepare("SELECT telegram_id FROM admin_telegram_ids WHERE telegram_id = ?").bind(telegramId).first();
      if (!exists) return { status: 404, data: { ok: false, error: "Сотрудник не найден." } };
      await env.HISTORY_DB.prepare("UPDATE admin_telegram_ids SET role = ? WHERE telegram_id = ?").bind(role, telegramId).run();
    } else if (body.action === "label") {
      if (!access.owner && access.role !== "admin") return { status: 403, data: { ok: false, error: "Менять подписи могут только владелец и администраторы." } };
      const telegramId = String(body.telegramId || "").trim();
      if (!/^\d{5,20}$/.test(telegramId)) return { status: 400, data: { ok: false, error: "Некорректный Telegram ID." } };
      const isOwnerAccount = telegramId === String(env.ADMIN_CHAT_ID || "");
      const exists = isOwnerAccount ? true : await env.HISTORY_DB.prepare("SELECT telegram_id FROM admin_telegram_ids WHERE telegram_id = ?").bind(telegramId).first();
      if (!exists) return { status: 404, data: { ok: false, error: "Администратор не найден в списке доступа." } };
      const label = String(body.label || "").trim().slice(0, 40);
      if (label) {
        await env.HISTORY_DB.prepare(
          "INSERT INTO admin_telegram_labels (telegram_id, label, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(telegram_id) DO UPDATE SET label = excluded.label, updated_at = excluded.updated_at, updated_by = excluded.updated_by"
        ).bind(telegramId, label, new Date().toISOString(), String(user.id)).run();
      } else {
        await env.HISTORY_DB.prepare("DELETE FROM admin_telegram_labels WHERE telegram_id = ?").bind(telegramId).run();
      }
    } else if (body.action === "remove") {
      if (!access.owner && access.role !== "admin") {
        return { status: 403, data: { ok: false, error: "Удалять сотрудников могут только владелец и администраторы." } };
      }
      const telegramId = String(body.telegramId || "").trim();
      if (!/^\d{5,20}$/.test(telegramId)) return { status: 400, data: { ok: false, error: "Некорректный Telegram ID." } };
      if (telegramId === String(user.id)) return { status: 403, data: { ok: false, error: "Нельзя удалить собственный аккаунт. Это вы." } };
      await env.HISTORY_DB.prepare("DELETE FROM admin_telegram_labels WHERE telegram_id = ?").bind(telegramId).run();
      await env.HISTORY_DB.prepare("DELETE FROM admin_telegram_ids WHERE telegram_id = ?").bind(telegramId).run();
    }
    const result = await env.HISTORY_DB.prepare(
      "SELECT a.telegram_id AS telegramId, a.added_at AS addedAt, COALESCE(a.role, 'admin') AS role, COALESCE(l.label, '') AS label FROM admin_telegram_ids a LEFT JOIN admin_telegram_labels l ON l.telegram_id = a.telegram_id ORDER BY a.added_at DESC LIMIT 500"
    ).all();
    const ownerId = String(env.ADMIN_CHAT_ID || "");
    const contacts = (result.results || []).filter(item => String(item.telegramId) !== ownerId);
    if (ownerId) {
      const ownerLabelRow = await env.HISTORY_DB.prepare(
        "SELECT label FROM admin_telegram_labels WHERE telegram_id = ?"
      ).bind(ownerId).first();
      contacts.unshift({ telegramId: ownerId, addedAt: null, role: "owner", label: String(ownerLabelRow?.label || "Администратор"), owner: true });
    }
    return { status: 200, data: { ok: true, contacts } };
  }
  if (pathname === "/api/admin/stock") {
    const productId = String(body.productId || "").slice(0, 40);
    const menu = await getSharedMenu(env);
    if (!menu || !(menu.products || []).some(item => String(item.id) === productId)) return { status: 404, data: { ok: false, error: "Товар не найден." } };
    const raw = body.stock;
    if (raw !== null && (!Number.isInteger(raw) || raw < 0)) return { status: 400, data: { ok: false, error: "Остаток должен быть целым неотрицательным числом." } };
    let stocks = { ...(menu.productStocks || {}) };
    if (env.HISTORY_DB) {
      await ensureSharedMenuSchema(env);
      const path = '$."' + productId + '"';
      const statement = raw === null
        ? env.HISTORY_DB.prepare("UPDATE menu_metadata SET product_stocks_json=json_remove(product_stocks_json, ?), updated_at=? WHERE menu_id='shared'").bind(path, new Date().toISOString())
        : env.HISTORY_DB.prepare("UPDATE menu_metadata SET product_stocks_json=json_set(product_stocks_json, ?, ?), updated_at=? WHERE menu_id='shared'").bind(path, raw, new Date().toISOString());
      const saved = await statement.run();
      if (!Number(saved?.meta?.changes)) return { status: 503, data: { ok: false, error: "Не удалось обновить остаток. Повторите попытку." } };
      const current = await env.HISTORY_DB.prepare("SELECT product_stocks_json FROM menu_metadata WHERE menu_id='shared'").first();
      try { stocks = JSON.parse(current?.product_stocks_json || "{}"); } catch {}
    } else {
      if (raw === null) delete stocks[productId]; else stocks[productId] = raw;
      await saveSharedMenu(env, { ...menu, productStocks: stocks });
    }
    try { await caches.default.delete(new Request(new URL(request.url).origin + "/api/menu?edge-cache=v6", { method: "GET" })); } catch {}
    return { status: 200, data: { ok: true, productStocks: stocks, updatedAt: new Date().toISOString() } };
  }
  if (pathname === "/api/admin/stoplist") {
    const menu = await getSharedMenu(env);
    const productId = String(body.productId || "").slice(0, 40);
    const product = (menu?.products || []).find(item => String(item.id) === productId);
    if (!product) return { status: 404, data: { ok: false, error: "Товар не найден в общем меню." } };
    let stopped = {};
    if (body.action === "remove") {
      if (env.HISTORY_DB) {
        await ensureSharedMenuSchema(env);
        const saved = await env.HISTORY_DB.prepare("UPDATE menu_metadata SET stopped_products_json=json_remove(stopped_products_json, ?), updated_at=? WHERE menu_id='shared'").bind('$."' + productId + '"', new Date().toISOString()).run();
        if (!Number(saved?.meta?.changes)) return { status: 503, data: { ok: false, error: "Не удалось изменить стоп-лист. Повторите попытку." } };
        const row = await env.HISTORY_DB.prepare("SELECT stopped_products_json FROM menu_metadata WHERE menu_id='shared'").first();
        try { stopped = JSON.parse(row?.stopped_products_json || "{}"); } catch {}
      } else {
        stopped = await env.PHONE_BOOK.get("shared:stoplist", "json") || {};
        delete stopped[productId];
        await env.PHONE_BOOK.put("shared:stoplist", JSON.stringify(stopped));
      }
    } else if (body.action === "set") {
      const durationMs = Number(body.durationMs);
      if (![1800000, 3600000, 7200000, 86400000, 0].includes(durationMs)) return { status: 400, data: { ok: false, error: "Выбран некорректный срок стоп-листа." } };
      const entry = { until: durationMs === 0 ? null : Date.now() + durationMs, productName: String(product.n || "") };
      if (env.HISTORY_DB) {
        await ensureSharedMenuSchema(env);
        const saved = await env.HISTORY_DB.prepare("UPDATE menu_metadata SET stopped_products_json=json_set(stopped_products_json, ?, json(?)), updated_at=? WHERE menu_id='shared'").bind('$."' + productId + '"', JSON.stringify(entry), new Date().toISOString()).run();
        if (!Number(saved?.meta?.changes)) return { status: 503, data: { ok: false, error: "Не удалось изменить стоп-лист. Повторите попытку." } };
        const row = await env.HISTORY_DB.prepare("SELECT stopped_products_json FROM menu_metadata WHERE menu_id='shared'").first();
        try { stopped = JSON.parse(row?.stopped_products_json || "{}"); } catch {}
      } else {
        stopped = await env.PHONE_BOOK.get("shared:stoplist", "json") || {};
        stopped[productId] = entry;
        await env.PHONE_BOOK.put("shared:stoplist", JSON.stringify(stopped));
      }
    } else return { status: 400, data: { ok: false, error: "Неизвестное действие стоп-листа." } };
    let notificationSent = true;
    const until = stopped[productId]?.until;
    const durationMs = Number(body.durationMs);
    const durationLabel = durationMs === 1800000 ? "30 минут" : durationMs === 3600000 ? "1 час" : durationMs === 7200000 ? "2 часа" : durationMs === 86400000 ? "24 часа" : "бессрочно";
    const message = body.action === "remove" ? "✅ BROASTED — позиция возвращена из стоп-листа\n" + String(product.n || "") : "⛔ BROASTED — позиция добавлена в стоп-лист\n" + String(product.n || "") + "\nСрок: " + durationLabel + (until ? "\nДо: " + new Date(until).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" }) : "");
    try {
      const recipients = await getAdminChatIds(env);
      for (const chatId of recipients) await telegramCall(env, "sendMessage", { chat_id: chatId, text: message, disable_web_page_preview: true });
    } catch (error) { notificationSent = false; }
    return { status: 200, data: { ok: true, stoppedProducts: stopped, notificationSent } };
  }
  if (pathname === "/api/admin/optimize-menu-images") {
    const incoming = body.images && typeof body.images === "object" && !Array.isArray(body.images) ? Object.entries(body.images) : [];
    if (!incoming.length || incoming.length > 200) return { status: 400, data: { ok: false, error: "Нет фотографий для сохранения." } };
    const totalBytes = new TextEncoder().encode(JSON.stringify(body.images)).length;
    if (totalBytes > 8 * 1024 * 1024) return { status: 413, data: { ok: false, error: "Пакет фотографий слишком большой." } };
    const updatedAt = new Date().toISOString();
    const valid = [];
    for (const [idRaw, data] of incoming) {
      const id = String(idRaw);
      if (!/^\d+$/.test(id) || typeof data !== "string") continue;
      const match = /^data:image\/(webp|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(data);
      if (!match) continue;
      const contentType = match[1] === "webp" ? "image/webp" : "image/jpeg";
      if (data.length > 700000) return { status: 413, data: { ok: false, error: "Одна фотография слишком большая." } };
      try {
        const binary = atob(match[2]);
        if (contentType === "image/webp" && (binary.length < 12 || binary.slice(0,4) !== "RIFF" || binary.slice(8,12) !== "WEBP")) continue;
        if (contentType === "image/jpeg" && (binary.length < 3 || binary.charCodeAt(0) !== 0xFF || binary.charCodeAt(1) !== 0xD8 || binary.charCodeAt(2) !== 0xFF)) continue;
      } catch { continue; }
      valid.push([id, data, contentType]);
    }
    if (!valid.length) return { status: 400, data: { ok: false, error: "Принимаются только корректные фотографии WebP или JPEG." } };
    let storedInD1 = false;
    if (env.HISTORY_DB) {
      try {
        await ensureSharedMenuSchema(env);
        const statements = valid.map(([id,data,contentType]) => env.HISTORY_DB.prepare(
          "INSERT INTO menu_product_images (product_id, image_data, content_type, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(product_id) DO UPDATE SET image_data = excluded.image_data, content_type = excluded.content_type, updated_at = excluded.updated_at"
        ).bind(id,data,contentType,updatedAt));
        statements.push(env.HISTORY_DB.prepare("UPDATE menu_metadata SET updated_at = ? WHERE menu_id = 'shared'").bind(updatedAt));
        await env.HISTORY_DB.batch(statements);
        storedInD1 = true;
      } catch (d1Error) {
        console.warn("BROASTED image save falling back from D1:", String(d1Error?.name || "D1Error"));
        try {
          const cleanup = valid.map(([id]) => env.HISTORY_DB.prepare("DELETE FROM menu_product_images WHERE product_id = ?").bind(id));
          if (cleanup.length) await env.HISTORY_DB.batch(cleanup);
        } catch {}
      }
    }
    if (!storedInD1) {
      if (!env.PHONE_BOOK) return { status: 503, data: { ok: false, error: "D1 недоступна, резервное хранилище KV тоже недоступно." } };
      try {
        for (const [id,data] of valid) await env.PHONE_BOOK.put("menu-image:" + id, data);
        await env.PHONE_BOOK.put("shared:images-updated-at", updatedAt);
      } catch (kvError) {
        return { status: 507, data: { ok: false, error: "Не удалось сохранить фотографии ни в D1, ни в KV." } };
      }
    } else if (env.PHONE_BOOK) {
      for (const [id] of valid) { try { await env.PHONE_BOOK.delete("menu-image:" + id); } catch {} }
      try { await env.PHONE_BOOK.delete("shared:images-updated-at"); } catch {}
    }
    const changed = valid.length;
    try { await caches.default.delete(new Request(new URL(request.url).origin + "/api/menu?edge-cache=v6", { method: "GET" })); } catch {}
    return { status: 200, data: { ok: true, optimized: changed, storedIn: storedInD1 ? "D1" : "KV", updatedAt } };
  }
  if (pathname === "/api/admin/cleanup-menu-images") {
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(String).filter(id => /^\d+$/.test(id)))].slice(0,200) : [];
    if (!ids.length) return { status: 400, data: { ok: false, error: "Не указаны фотографии для очистки." } };
    if (env.HISTORY_DB) {
      const statements = ids.map(id => env.HISTORY_DB.prepare("DELETE FROM menu_product_images WHERE product_id = ?").bind(id));
      await env.HISTORY_DB.batch(statements);
    }
    if (env.PHONE_BOOK) {
      for (const id of ids) await env.PHONE_BOOK.delete("menu-image:" + id);
      const legacy = await env.PHONE_BOOK.get("shared:menu", "json");
      if (legacy && Array.isArray(legacy.products)) {
        let changed = false;
        for (const product of legacy.products) {
          if (ids.includes(String(product.id)) && typeof product.image === "string" && product.image.startsWith("data:image/")) {
            product.image = "";
            changed = true;
          }
        }
        if (changed) await env.PHONE_BOOK.put("shared:menu", JSON.stringify(legacy));
      }
    }
    const updatedAt = new Date().toISOString();
    try { await env.PHONE_BOOK.put("shared:images-updated-at", updatedAt); } catch {}
    try { await caches.default.delete(new Request(new URL(request.url).origin + "/api/menu?edge-cache=v6", { method: "GET" })); } catch {}
    return { status: 200, data: { ok: true, removed: ids.length, updatedAt } };
  }
  if (pathname === "/api/admin/menu") {
    const products = Array.isArray(body.products) ? body.products : [];
    const categories = Array.isArray(body.categories) ? body.categories : [];
    // Product IDs are embedded in HTML data attributes throughout the Mini App.
    // Keep them numeric so malformed/admin-imported IDs cannot inject markup.
    if (products.some(p => !/^\d{1,24}$/.test(String(p?.id ?? "")))) {
      return { status: 400, data: { ok: false, error: "У товара некорректный идентификатор. Обнови меню и попробуй снова." } };
    }
    if (products.some(p => !Number.isFinite(Number(p?.p)) || Number(p.p) < 1)) {
      return { status: 400, data: { ok: false, error: "Цена каждого товара должна быть положительным числом." } };
    }
    if (products.some(p => typeof p?.image === "string" && p.image.startsWith("data:image/"))) return { status: 400, data: { ok: false, error: "Фотография должна быть отправлена отдельно и только в формате WebP." } };
    if (products.length > 200 || categories.length > 80) return { status: 400, data: { ok: false, error: "Слишком много товаров или категорий." } };
    const cleanProducts = products.map(p => ({
      id: String(p.id).slice(0, 40), c: String(p.c || "").slice(0, 80),
      n: String(p.n || "").slice(0, 120), d: String(p.d || "").slice(0, 500),
      p: Math.max(0, Math.round(Number(p.p) || 0)), e: String(p.e || "🍗").slice(0, 16),
      composition: String(p.composition || "").slice(0, 2000),
      kbju: String(p.kbju || "").slice(0, 300),
      w: String(p.w ?? "").slice(0, 20),
      wu: String(p.wu || "г").slice(0, 8),
      image: typeof p.image === "string" && /^\/api\/menu-image\/[A-Za-z0-9_-]+(?:\?.*)?$/.test(p.image) ? p.image : ""
    }));
    if (cleanProducts.some(p => !p.n || !p.c || !p.p)) return { status: 400, data: { ok: false, error: "У каждого товара должны быть название, категория и цена." } };
    const rawStocks = body.productStocks && typeof body.productStocks === "object" && !Array.isArray(body.productStocks) ? body.productStocks : {};
    const productStocks = Object.fromEntries(Object.entries(rawStocks).slice(0, 500).filter(([id, value]) => /^\d+$/.test(String(id)) && Number.isInteger(value) && value >= 0).map(([id, value]) => [String(id), value]));
    const value = JSON.stringify({ products: cleanProducts, categories: categories.map(x => String(x).slice(0, 80)).filter(Boolean).slice(0, 80), productStocks, updatedAt: new Date().toISOString() });
    if (new TextEncoder().encode(value).length > 20 * 1024 * 1024) return { status: 413, data: { ok: false, error: "Меню слишком большое. Уменьши размер фотографий." } };
    const seenProductIds = new Set();
    for (const product of cleanProducts) {
      if (!product.id || seenProductIds.has(product.id)) return { status: 400, data: { ok: false, error: "У товаров должны быть уникальные идентификаторы." } };
      seenProductIds.add(product.id);
      if (new TextEncoder().encode(JSON.stringify(product)).length > 1900000) {
        return { status: 413, data: { ok: false, error: "Фотография одного товара слишком большая для хранения. Уменьши её размер." } };
      }
    }
    await saveSharedMenu(env, JSON.parse(value), { preserveProductStocks: true });
    return { status: 200, data: { ok: true, updatedAt: new Date().toISOString() } };
  }
  if (pathname === "/api/admin/orders") {
    let orders = [];
    if (env.HISTORY_DB) {
      try {
        const result = await env.HISTORY_DB.prepare(
          "SELECT order_json FROM orders ORDER BY created_at DESC LIMIT 1000"
        ).all();
        orders = (result.results || []).map(row => {
          try { return JSON.parse(row.order_json); } catch { return null; }
        }).filter(Boolean);
      } catch (d1Error) {
        console.warn("BROASTED admin order list falling back from D1:", String(d1Error?.name || "D1Error"));
      }
      try {
        const listed = await env.PHONE_BOOK.list({ prefix: "order-fallback:", limit: 1000 });
        const known = new Set(orders.map(order => String(order.orderId)));
        for (const entry of listed.keys || []) {
          const order = await env.PHONE_BOOK.get(entry.name, "json");
          if (order && !known.has(String(order.orderId))) orders.push(order);
        }
      } catch (kvError) {
        console.warn("BROASTED fallback order list unavailable:", String(kvError?.name || "KVError"));
      }
    }
    if (!env.HISTORY_DB) {
      let orderIds = await env.PHONE_BOOK.get("orders:index", "json");
      if (!Array.isArray(orderIds)) orderIds = [];
      for (const id of orderIds.slice(-1000).reverse()) {
        const order = await env.PHONE_BOOK.get("order:" + String(id), "json");
        if (order) orders.push(order);
      }
      if (!orders.length) {
        try {
          const listed = await env.PHONE_BOOK.list({ prefix: "order:", limit: 1000 });
          for (const entry of listed.keys || []) {
            const order = await env.PHONE_BOOK.get(entry.name, "json");
            if (order) orders.push(order);
          }
        } catch {}
      }
    }
    orders.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    return { status: 200, data: { ok: true, orders } };
  }
  const orderId = String(body.orderId || "").trim();
  if (!/^BR-[A-Za-z0-9-]{4,24}$/.test(orderId)) {
    return { status: 400, data: { ok: false, error: "Некорректный номер заказа" } };
  }
  if (pathname === "/api/admin/order") {
    const order = await getOrder(env, orderId, true);
    if (!order) return { status: 404, data: { ok: false, error: "Заказ не найден" } };
    return { status: 200, data: { ok: true, order } };
  }
  if (pathname === "/api/admin/accept") {
    const result = await markOrderAccepted(env, orderId);
    return { status: result.ok ? 200 : 404, data: result };
  }
  if (pathname === "/api/admin/status") {
    const requestedStatus = String(body.status || "");
    const result = await updateOrderStatus(env, orderId, requestedStatus);
    const statusCode = result.ok ? 200 : (result.notFound ? 404 : 400);
    return { status: statusCode, data: result };
  }
  return { status: 404, data: { ok: false, error: "Not found" } };
}

async function handleTelegramWebhook(request, env) {
  if (!env.WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
    return new Response("Forbidden", { status: 403 });
  }
  if (!env.PHONE_BOOK || !env.BOT_TOKEN) return new Response("Not configured", { status: 503 });

  let update;
  const parsedUpdate = await readJsonBodyLimited(request, 1024 * 1024);
  if (!parsedUpdate.ok) return new Response(parsedUpdate.tooLarge ? "Payload too large" : "Bad request", { status: parsedUpdate.tooLarge ? 413 : 400 });
  update = parsedUpdate.value;
  if (!update || typeof update !== "object" || Array.isArray(update)) return new Response("Bad request", { status: 400 });
  const callback = update?.callback_query;
  if (callback) {
    const callbackChatId = String(callback.message?.chat?.id || "");
    const callbackUserId = String(callback.from?.id || "");
    const callbackData = String(callback.data || "");
    const statusMatch = /^status:(BR-[A-Za-z0-9-]{4,24}):(accepted|preparing|ready|courier|completed|cancelled)$/.exec(callbackData);
    const legacyAcceptMatch = /^accept:(BR-[A-Za-z0-9-]{4,24})$/.exec(callbackData);
    const orderId = statusMatch?.[1] || legacyAcceptMatch?.[1];
    const nextStatus = statusMatch?.[2] || (legacyAcceptMatch ? "accepted" : null);
    const access = await getAdminAccess({ id: callbackUserId }, env);
    // Authorize the person who clicked, not merely the chat containing the button.
    // This prevents non-admin members of a configured staff group from changing orders.
    if (!orderId || !nextStatus || !access.allowed) {
      await telegramCall(env, "answerCallbackQuery", {
        callback_query_id: callback.id,
        text: "Нет доступа к изменению статуса заказа.",
        show_alert: true
      }).catch(() => {});
      return new Response("OK");
    }
    const result = await updateOrderStatus(env, orderId, nextStatus, {
      chatId: callback.message?.chat?.id,
      messageId: callback.message?.message_id
    });
    const statusMessages = {
      accepted: "Заказ принят.",
      preparing: "Заказ переведён в приготовление.",
      ready: "Заказ отмечен готовым.",
      courier: "Заказ передан курьеру.",
      completed: result.order?.mode === "delivery" ? "Заказ отмечен как доставленный." : "Заказ отмечен как выданный.",
      cancelled: "Заказ отменён."
    };
    await telegramCall(env, "answerCallbackQuery", {
      callback_query_id: callback.id,
      text: result.ok ? statusMessages[nextStatus] : (result.error || "Не удалось изменить статус.")
    }).catch(() => {});
    return new Response("OK");
  }

  const message = update?.message;
  const contact = message?.contact;
  const sender = message?.from;
  if (!message || !sender?.id || message.chat?.type !== "private") return new Response("OK");

  const messageText = String(message.text || "").trim();
  if (!contact && messageText === "ℹ️ Зачем нужен номер?") {
    await telegramCall(env, "sendMessage", {
      chat_id: sender.id,
      text: "ℹ️ Зачем нужен номер телефона?\n\nНомер нужен, чтобы подтвердить ваш контакт и при необходимости связаться с вами по заказу.\n\n🔒 Конфиденциальность: в основной базе приложения личные данные заказа хранятся, пока заказ выполняется. После завершения или отмены предусмотрено их автоматическое удаление примерно через 24 часа. Отдельно завершённые и отменённые заказы могут сохраняться в архиве заказов заведения на Google Диске: туда попадают номер и дата заказа, состав, сумма, телефон, имя и Telegram ID. Этот архив ведётся отдельно — автоматическое удаление через 24 часа и удаление профиля его не затрагивают.\n\nСамостоятельно удалить аккаунт можно в настройках профиля приложения. Если есть незавершённый заказ, удаление будет недоступно до его выдачи или отмены. По вопросам заказа: +7 (911) 922-63-36.\n\nНажимая «Подтвердить номер», вы отправляете боту свой контакт через Telegram.",
      reply_markup: {
        keyboard: [[{ text: "📱 Подтвердить номер", request_contact: true }], [{ text: "ℹ️ Зачем нужен номер?" }]],
        resize_keyboard: true,
        one_time_keyboard: false,
        is_persistent: true
      }
    });
    return new Response("OK");
  }
  if (!contact && /^\/start(?:@\w+)?(?:\s+\S+)?$/i.test(messageText)) {
    const saved = await getVerifiedPhoneRecord(env, sender.id);
    if (saved?.phone) {
      const miniAppUrl = String(env.MINI_APP_URL || "https://broasted-miniapp-test.pages.dev/").trim();
      await telegramCall(env, "sendMessage", {
        chat_id: sender.id,
        text: "🍗 Добро пожаловать в BROASTED!\n\nВы уже подтвердили номер телефона. Выбирайте любимые блюда, собирайте заказ и наслаждайтесь хрустящей курочкой.",
        reply_markup: {
          inline_keyboard: [[{ text: "🔥 ХОЧУ BROASTED", web_app: { url: miniAppUrl } }]]
        }
      });
      const savedDigits = normalizeAdminPhone(saved.phone);
      if (savedDigits && await env.PHONE_BOOK.get("admin-phone:" + savedDigits)) {
        await notifyAdminAccess(env, sender.id, savedDigits);
      }
    } else {
      await telegramCall(env, "sendMessage", {
        chat_id: sender.id,
        text: "🍗 Добро пожаловать в BROASTED!\n\nЭто официальный бот нашего заведения для доступа к меню и оформления заказов на самовывоз. Здесь вы сможете выбрать блюда, добавить их в корзину и отправить заказ.\n\nЧтобы начать, подтвердите свой номер телефона кнопкой «Подтвердить номер». Это нужно для регистрации и связи по заказу.",
        reply_markup: {
          keyboard: [[{ text: "📱 Подтвердить номер", request_contact: true }], [{ text: "ℹ️ Зачем нужен номер?" }]],
          resize_keyboard: true,
          one_time_keyboard: false,
          is_persistent: true
        }
      });
    }
    return new Response("OK");
  }

  if (!contact) return new Response("OK");

  // Accept only the sender's own Telegram contact, never a contact forwarded from another person.
  if (!contact.user_id || Number(contact.user_id) !== Number(sender.id) || !contact.phone_number) {
    await telegramCall(env, "sendMessage", {
      chat_id: sender.id,
      text: "Не удалось подтвердить номер. Нажмите кнопку и отправьте именно свой контакт."
    }).catch(() => {});
    return new Response("OK");
  }

  const phone = String(contact.phone_number).trim().slice(0, 40);
  const digits = normalizeAdminPhone(phone);
  const isAdminPhone = String(sender.id) === String(env.ADMIN_CHAT_ID) ||
    Boolean(await env.PHONE_BOOK.get("admin-phone:" + digits));
  const contactRecord = {
    telegramId: String(sender.id),
    phone,
    verified: true,
    verifiedAt: new Date().toISOString(),
    permanent: Boolean(isAdminPhone)
  };
  const existingProfile = await getCustomerProfile(env, sender.id);
  const customerProfile = isAdminPhone ? existingProfile : {
    telegramId: String(sender.id),
    name: existingProfile?.name || "",
    phone,
    phoneVerified: true,
    createdAt: existingProfile?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  await saveCustomerData(env, sender.id, contactRecord, customerProfile);
  const miniAppUrl = String(env.MINI_APP_URL || "https://j86dkqg8nm-lab.github.io/broasted-miniapp/").trim();
  await telegramCall(env, "sendMessage", {
    chat_id: sender.id,
    text: "✅ Номер телефона подтверждён!\n\n🍗 Добро пожаловать в BROASTED!\n\nВсё готово! Выбирай любимые блюда, собирай заказ и наслаждайся хрустящей курочкой.\n\nОткройте меню BROASTED, чтобы выбрать блюда и оформить заказ.",
    reply_markup: {
      inline_keyboard: [[{ text: "🔥 ХОЧУ BROASTED", web_app: { url: miniAppUrl } }]]
    }
  });
  await telegramCall(env, "sendMessage", {
    chat_id: sender.id,
    text: "🔔 <b>Включите уведомления BROASTED!</b>\n\nЧтобы не пропустить принятие заказа и сообщение о готовности, откройте этот чат, нажмите на название BROASTED сверху → «Уведомления» и включите звук. Проверьте, что чат не переведён в беззвучный режим.",
    parse_mode: "HTML",
    disable_notification: false,
    disable_web_page_preview: true,
    reply_markup: { remove_keyboard: true }
  }).catch(error => console.warn("BROASTED notification prompt failed:", String(error?.message || error).slice(0, 180)));
  if (isAdminPhone && String(sender.id) !== String(env.ADMIN_CHAT_ID)) {
    await notifyAdminAccess(env, sender.id, digits);
  }
  return new Response("OK");
}

async function runIntegrityAudit(env) {
  const issues = [];
  const warnings = [];
  const counts = { orders: 0, acceptedMarkers: 0, telegramUsers: 0, adminPhones: 0, products: 0 };
  const scan = async (prefix, cap = 5000) => {
    const keys = [];
    let cursor;
    let complete = false;
    try {
      while (keys.length < cap) {
        const page = await env.PHONE_BOOK.list({ prefix, limit: Math.min(1000, cap - keys.length), cursor });
        keys.push(...(page.keys || []));
        complete = page.list_complete === true;
        if (complete || !page.cursor) break;
        cursor = page.cursor;
      }
      return { keys, complete, available: true };
    } catch (error) {
      console.warn("BROASTED integrity KV scan unavailable:", prefix, String(error?.message || error).slice(0, 180));
      return { keys, complete: false, available: false };
    }
  };
  const readJson = async key => {
    try { return await env.PHONE_BOOK.get(key, "json"); }
    catch { return null; }
  };
  const validateOrder = (order, id) => {
    if (!order || typeof order !== "object") { issues.push("ORDER_JSON_INVALID"); return; }
    if (String(order.orderId || "") !== String(id)) issues.push("ORDER_ID_MISMATCH");
    if (!["pending", "accepted", "preparing", "ready", "completed", "cancelled"].includes(order.status)) issues.push("ORDER_STATUS_INVALID");
    if (!order.createdAt || !Number.isFinite(Date.parse(order.createdAt))) issues.push("ORDER_DATE_INVALID");
    if (!Array.isArray(order.items) || order.items.length < 1 || order.items.length > 20) issues.push("ORDER_ITEMS_INVALID");
    else {
      const calculated = order.items.reduce((sum, item) => {
        const price = Number(item.price), qty = Number(item.qty);
        return sum + (Number.isFinite(price) && Number.isInteger(qty) && qty > 0 ? price * qty : NaN);
      }, 0);
      if (!Number.isFinite(calculated) || calculated !== Number(order.total)) issues.push("ORDER_TOTAL_MISMATCH");
    }
  };

  const [orderScan, acceptedScan, userScan, adminScan] = await Promise.all([
    scan("order:"), scan("accepted:"), scan("telegram:"), scan("admin-phone:")
  ]);
  counts.acceptedMarkers = acceptedScan.keys.length;
  const telegramUserKeys = userScan.keys.filter(entry => /^telegram:\d+$/.test(entry.name));
  const orderIds = new Set();

  if (env.HISTORY_DB) {
    try {
      const rows = await env.HISTORY_DB.prepare("SELECT order_id, order_json FROM orders").all();
      counts.orders = (rows.results || []).length;
      for (const row of rows.results || []) {
        const id = String(row.order_id || "");
        orderIds.add(id);
        let order;
        try { order = JSON.parse(row.order_json || "null"); }
        catch { issues.push("ORDER_JSON_INVALID"); continue; }
        validateOrder(order, id);
      }
      const profiles = await env.HISTORY_DB.prepare("SELECT COUNT(*) AS count FROM customer_profiles").first();
      const adminContacts = await env.HISTORY_DB.prepare("SELECT COUNT(*) AS count FROM admin_contacts").first();
      counts.telegramUsers = Number(profiles?.count) || 0;
      counts.adminPhones = Number(adminContacts?.count) || 0;
    } catch (error) {
      console.error("BROASTED D1 integrity read failed:", String(error?.message || error).slice(0, 180));
      issues.push("D1_INTEGRITY_READ_FAILED");
    }
    if ([orderScan, acceptedScan, userScan, adminScan].some(x => !x.available)) warnings.push("KV_SCAN_UNAVAILABLE");
    else if (![orderScan, acceptedScan, userScan, adminScan].every(x => x.complete)) warnings.push("KV_SCAN_LIMIT_REACHED");
  } else {
    counts.orders = orderScan.keys.length;
    counts.telegramUsers = telegramUserKeys.length;
    counts.adminPhones = adminScan.keys.length;
    if (![orderScan, acceptedScan, userScan, adminScan].every(x => x.available)) issues.push("KV_SCAN_UNAVAILABLE");
    else if (![orderScan, acceptedScan, userScan, adminScan].every(x => x.complete)) issues.push("KV_SCAN_LIMIT_REACHED");
  }

  for (const entry of orderScan.keys) {
    const id = entry.name.slice(6);
    orderIds.add(id);
    validateOrder(await readJson(entry.name), id);
  }
  for (const entry of acceptedScan.keys) {
    const id = entry.name.slice(9);
    const marker = await readJson(entry.name);
    if (!marker || !marker.acceptedAt || !Number.isFinite(Date.parse(marker.acceptedAt))) issues.push("ACCEPTED_MARKER_INVALID");
    if (!orderIds.has(id)) issues.push("ORPHAN_ACCEPTED_MARKER");
  }
  for (const entry of telegramUserKeys) {
    const record = await readJson(entry.name);
    if (!record || !record.telegramId || !record.phone || !record.verifiedAt) issues.push("TELEGRAM_USER_RECORD_INVALID");
  }
  for (const entry of adminScan.keys) {
    const record = await readJson(entry.name);
    if (!record || !record.phone || !record.addedAt) issues.push("ADMIN_PHONE_RECORD_INVALID");
  }

  try {
    const menu = await getSharedMenu(env);
    if (menu) {
      if (!Array.isArray(menu.products) || !Array.isArray(menu.categories)) issues.push("MENU_STRUCTURE_INVALID");
      else {
        counts.products = menu.products.length;
        const ids = new Set();
        for (const product of menu.products) {
          const id = String(product?.id ?? "");
          if (!id || ids.has(id)) issues.push("MENU_PRODUCT_ID_INVALID");
          ids.add(id);
          if (!product?.n || !product?.c || !Number.isFinite(Number(product?.p)) || Number(product.p) <= 0) issues.push("MENU_PRODUCT_FIELDS_INVALID");
        }
      }
    }
  } catch { issues.push("MENU_JSON_INVALID"); }

  return {
    ok: issues.length === 0,
    checkedAt: new Date().toISOString(),
    counts,
    issues: [...new Set(issues)],
    warnings: [...new Set(warnings)]
  };
}

async function runScheduledOrderSafely(orderId, processOrder) {
  try {
    await processOrder();
    return true;
  } catch (error) {
    console.error(
      "BROASTED scheduled order processing failed; remaining orders will continue:",
      String(orderId),
      String(error?.message || error).slice(0, 180)
    );
    return false;
  }
}

async function processSourceBackupRequest(env) {
  let sourceBackupRequest = null;
  try {
    sourceBackupRequest = await env.PHONE_BOOK.get("google-drive:source-backup-requested");
  } catch (error) {
    console.error(
      "BROASTED source backup request check deferred; scheduled order processing will continue:",
      String(error?.message || error).slice(0, 180)
    );
    return;
  }
  if (sourceBackupRequest !== "1") return;
  try {
    const backup = await googleDriveSourceBackup(env);
    await env.PHONE_BOOK.put("google-drive:source-backup-result", JSON.stringify({at:new Date().toISOString(),ok:true,...backup}), {expirationTtl: 7 * 86400});
    // Keep the request queued until the backup and its success receipt are saved.
    await env.PHONE_BOOK.delete("google-drive:source-backup-requested").catch(() => {});
  } catch (error) {
    const message = String(error?.message || error).slice(0, 300);
    await env.PHONE_BOOK.put("google-drive:source-backup-result", JSON.stringify({at:new Date().toISOString(),ok:false,error:message}), {expirationTtl: 7 * 86400}).catch(() => {});
    console.error("BROASTED source backup failed; request remains queued for retry:", message.slice(0, 180));
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const configuredOrigins = String(env.ALLOWED_ORIGIN || "https://j86dkqg8nm-lab.github.io")
      .split(",").map(value => value.trim()).filter(Boolean);
    const allowedOrigin = origin && configuredOrigins.includes(origin)
      ? origin
      : (configuredOrigins[0] || "https://j86dkqg8nm-lab.github.io");

    if (url.pathname === "/api/google-drive/callback" && request.method === "GET") {
      const state=url.searchParams.get("state")||"",code=url.searchParams.get("code")||"";
      if (!env.HISTORY_DB || !state || !code || url.searchParams.get("error")) return new Response("Google OAuth authorization failed.",{status:400});
      await env.HISTORY_DB.prepare("CREATE TABLE IF NOT EXISTS google_drive_oauth (key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL, expires_at INTEGER)").run();
      const stateRow=await env.HISTORY_DB.prepare("SELECT value_json,expires_at FROM google_drive_oauth WHERE key = ?").bind("state:"+state).first();
      const ownerId=stateRow && Number(stateRow.expires_at)>Date.now() ? JSON.parse(stateRow.value_json||"null") : null;
      if(!ownerId) return new Response("Google OAuth state expired or invalid. Please reconnect.",{status:400});
      await env.HISTORY_DB.prepare("DELETE FROM google_drive_oauth WHERE key = ?").bind("state:"+state).run();
      const redirectUri="https://broasted-orders-api.j86dkqg8nm.workers.dev/api/google-drive/callback";
      const response=await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},
        body:new URLSearchParams({code,client_id:env.GOOGLE_CLIENT_ID,client_secret:env.GOOGLE_CLIENT_SECRET,redirect_uri:redirectUri,grant_type:"authorization_code"})});
      const tokens=await response.json().catch(()=>({}));
      if(!response.ok||!tokens.refresh_token) return new Response("Google did not return a refresh token. Reconnect and grant access.",{status:502});
      const iv=crypto.getRandomValues(new Uint8Array(12));
      const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(env.GOOGLE_CLIENT_SECRET));
      const key=await crypto.subtle.importKey("raw",digest,{name:"AES-GCM"},false,["encrypt"]);
      const encrypted=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,new TextEncoder().encode(tokens.refresh_token));
      const encode=bytes=>btoa(String.fromCharCode(...new Uint8Array(bytes)));
      await env.HISTORY_DB.prepare("INSERT OR REPLACE INTO google_drive_oauth (key,value_json,expires_at) VALUES (?, ?, NULL)")
        .bind("refresh-token",JSON.stringify({iv:encode(iv),data:encode(encrypted)})).run();
      return new Response("<!doctype html><meta charset=utf-8><title>BROASTED</title><h2>Google Drive подключён</h2><p>Вернитесь в приложение BROASTED.</p><a href='https://broasted-miniapp-test.pages.dev/'>Открыть BROASTED</a>",{headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"}});
    }
    if (url.pathname === "/api/address/search" && request.method === "GET") {
      return handleGarAddressSearch(url, env, allowedOrigin);
    }


    if (url.pathname === "/api/delivery/verify-manual" && request.method === "POST") {
      const parsed = await readJsonBodyLimited(request, 16 * 1024);
      if (!parsed.ok) return json({ok:false,error:"Некорректный запрос."},400,allowedOrigin);
      const body=parsed.value;
      const user=await verifyTelegramInitData(body?.initData,env.BOT_TOKEN);
      if(!user?.id) return json({ok:false,error:"Откройте приложение через Telegram."},401,allowedOrigin);
      if(!env.HISTORY_DB) return json({ok:false,error:"Проверка зоны доставки временно недоступна."},503,allowedOrigin);
      try {
        const verified=await resolveGarManualAddress(env,body.streetId,body.houseId,body.street,body.house);
        const row=await env.HISTORY_DB.prepare("SELECT value_json FROM app_settings WHERE setting_key = 'delivery_zones'").first();
        const saved=row?.value_json?JSON.parse(row.value_json):null;
        const zones=Array.isArray(saved?.zones)?saved.zones:[];
        const validZones=zones.filter(zone=>isValidDeliveryGeometry(zone?.geometry||zone));
        if(!validZones.length) return json({ok:false,error:"Зона доставки ещё не настроена или недоступна."},409,allowedOrigin);
        const point=[verified.point.lon,verified.point.lat];
        if(!validZones.some(zone=>deliveryPointInGeometry(point,zone?.geometry||zone))) {
          return json({ok:false,verified:false,insideZone:false,error:"Этот дом существует, но находится за пределами зоны доставки.",matchedAddress:verified.matchedAddress},422,allowedOrigin);
        }
        const proof = await createDeliveryProof(env, user.id, verified.street, verified.house, verified.point.lat, verified.point.lon);
        return json({ok:true,verified:true,insideZone:true,street:verified.street,house:verified.house,point:verified.point,matchedAddress:verified.matchedAddress,proof},200,allowedOrigin);
      } catch(error) {
        const status=Number(error?.status)||503;
        return json({ok:false,verified:false,error:error?.message||"Не удалось подтвердить адрес."},status,allowedOrigin);
      }
    }

    if (url.pathname === "/api/delivery/zones" && request.method === "GET") {
      if (!env.HISTORY_DB) return json({ ok: false, error: "База зон доставки недоступна." }, 503, allowedOrigin);
      try {
        const row = await env.HISTORY_DB.prepare("SELECT value_json, updated_at FROM app_settings WHERE setting_key = 'delivery_zones'").first();
        const saved = row?.value_json ? JSON.parse(row.value_json) : null;
        const zones = Array.isArray(saved?.zones) ? saved.zones : [];
        return json({ ok: true, zones, updatedAt: saved?.updatedAt || row?.updated_at || null }, 200, allowedOrigin);
      } catch (error) {
        console.error("BROASTED delivery zones read failed:", String(error?.message || error).slice(0, 160));
        return json({ ok: false, error: "Не удалось загрузить зону доставки." }, 503, allowedOrigin);
      }
    }

    if (url.pathname === "/api/delivery/verify-map" && request.method === "POST") {
      const parsed = await readJsonBodyLimited(request, 16 * 1024);
      if (!parsed.ok) return json({ok:false,error:"Некорректный запрос."},400,allowedOrigin);
      const body = parsed.value || {};
      const user = await verifyTelegramInitData(body.initData, env.BOT_TOKEN);
      if (!user?.id) return json({ok:false,error:"Откройте приложение через Telegram."},401,allowedOrigin);
      const lat = Number(body.lat), lon = Number(body.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 59.5 || lat > 60.5 || lon < 29 || lon > 31) {
        return json({ok:false,error:"Выберите точку в Санкт-Петербурге."},400,allowedOrigin);
      }
      if (!env.HISTORY_DB) return json({ok:false,error:"Проверка зоны доставки временно недоступна."},503,allowedOrigin);
      let verificationStage = "zone-read";
      try {
        const row = await env.HISTORY_DB.prepare("SELECT value_json FROM app_settings WHERE setting_key = 'delivery_zones'").first();
        const saved = row?.value_json ? JSON.parse(row.value_json) : null;
        const zones = Array.isArray(saved?.zones) ? saved.zones : [];
        const validZones = zones.filter(zone => isValidDeliveryGeometry(zone?.geometry || zone));
        if (!validZones.length) return json({ok:false,error:"Зона доставки ещё не настроена или недоступна."},409,allowedOrigin);
        if (!validZones.some(zone => deliveryPointInGeometry([lon,lat],zone?.geometry || zone))) {
          return json({ok:false,verified:false,insideZone:false,error:"Выбранная точка находится за пределами зоны доставки."},422,allowedOrigin);
        }

        // Use the OpenStreetMap Nominatim reverse endpoint directly. The old
        // OpenGeocoder proxy was an unnecessary single point of failure here.
        verificationStage = "nominatim-reverse";
        const params = new URLSearchParams({
          format:"jsonv2",lat:String(lat),lon:String(lon),zoom:"18",
          addressdetails:"1","accept-language":"ru"
        });
        const upstream = await fetch("https://nominatim.openstreetmap.org/reverse?"+params.toString(), {
          headers:{"Accept":"application/json","User-Agent":"BROASTED/1.0 (delivery address verification)","Accept-Language":"ru"}
        });
        const payload = await upstream.json().catch(()=>null);
        if (!upstream.ok || !payload) {
          console.error("BROASTED Nominatim reverse failed:",upstream.status);
          return json({ok:false,verified:false,insideZone:true,error:"Не удалось получить адрес из OpenStreetMap (HTTP "+upstream.status+"). Можно выбрать дом точнее или воспользоваться ручным вводом."},503,allowedOrigin);
        }
        const address = payload.address || {};
        const street = String(address.road || address.pedestrian || address.residential || address.footway || address.path || "").trim();
        const house = String(address.house_number || "").trim();
        const locality = [address.city,address.town,address.village,address.municipality,address.city_district,address.state_district,address.county,address.state].filter(Boolean).join(" ").toLocaleLowerCase("ru");
        if (!street || !house) {
          return json({ok:false,verified:false,insideZone:true,error:"OpenStreetMap не содержит полного адреса этого дома. Попробуйте немного переместить метку на здание или введите адрес вручную."},422,allowedOrigin);
        }
        if (locality && !locality.includes("санкт") && !locality.includes("петербург")) {
          return json({ok:false,verified:false,insideZone:true,error:"Выбранный адрес не относится к Санкт-Петербургу."},422,allowedOrigin);
        }
        const proof = await createDeliveryProof(env, user.id, street, house, lat, lon);
        return json({ok:true,verified:true,insideZone:true,street,house,point:{lat,lon},matchedAddress:String(payload.display_name || (street+", "+house)),proof},200,allowedOrigin);
      } catch (error) {
        const detail = String(error?.message || error || "Unknown error").replace(/[\r\n]/g," ").slice(0,140);
        console.error("BROASTED map address verification failed at",verificationStage+":",detail);
        return json({ok:false,verified:false,error:"Сбой проверки ("+verificationStage+"): "+detail},503,allowedOrigin);
      }
    }

    if (url.pathname === "/api/delivery/reverse" && request.method === "GET") {
      const lat = Number(url.searchParams.get("lat"));
      const lon = Number(url.searchParams.get("lon"));
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
        return json({ ok: false, error: "Нужны корректные координаты точки." }, 400, allowedOrigin);
      }
      try {
        const params = new URLSearchParams({ lat: String(lat), lon: String(lon), zoom: "18", lang: "ru" });
        const upstream = await fetch("https://opengeocoder.net/api/v1/reverse?" + params.toString(), {
          headers: { "Accept": "application/json", "User-Agent": "BROASTED/1.0", "Accept-Language": "ru,en;q=0.8" }
        });
        const payload = await upstream.json().catch(() => null);
        if (!upstream.ok || !payload) return json({ ok: false, error: "Сервис адресов временно недоступен." }, 503, allowedOrigin);
        return json({ ok: true, result: payload.result || payload }, 200, allowedOrigin);
      } catch (error) {
        console.warn("BROASTED reverse geocoding failed:", String(error?.message || error).slice(0, 140));
        return json({ ok: false, error: "Не удалось определить адрес автоматически." }, 503, allowedOrigin);
      }
    }

    if (url.pathname === "/api/watchdog/integrity" && request.method === "GET") {
      if (!hasBotBearer(request, env)) {
        return json({ ok: false, error: "Unauthorized" }, 401, allowedOrigin);
      }
      if (!env.PHONE_BOOK) return json({ ok: false, error: "Storage is not configured" }, 503, allowedOrigin);
      try {
        const audit = await runIntegrityAudit(env);
        return json(audit, audit.ok ? 200 : 503, allowedOrigin);
      } catch (error) {
        return json({ ok: false, error: "Integrity audit failed", detail: String(error?.message || "Unknown error").slice(0, 180) }, 502, allowedOrigin);
      }
    }

    if (url.pathname === "/api/watchdog/order-readiness" && request.method === "GET") {
      if (!hasBotBearer(request, env)) {
        return json({ ok: false, error: "Unauthorized" }, 401, allowedOrigin);
      }
      if (!env.PHONE_BOOK || !env.ADMIN_CHAT_ID) {
        return json({ ok: false, error: "Order service is not configured" }, 503, allowedOrigin);
      }
      try {
        const menu = await getSharedMenu(env);
        if (!menu || !Array.isArray(menu.products) || menu.products.length < 1 ||
            !Array.isArray(menu.categories) || menu.categories.length < 1) {
          return json({ ok: false, dependency: "catalog", error: "Каталог заказов недоступен или пуст" }, 503, allowedOrigin);
        }
        let kvListAvailable = true;
        let kvListDetail = null;
        try {
          await env.PHONE_BOOK.list({ prefix: "telegram:", limit: 1 });
        } catch (error) {
          // KV.list is used for staff fan-out and scheduled reminders, but order intake
          // has an owner-only fallback and must remain available when the daily list quota is exhausted.
          kvListAvailable = false;
          kvListDetail = String(error?.message || "KV list failed").slice(0, 180);
        }
        await telegramCall(env, "getMe", {});
        return json({
          ok: true,
          checks: { catalogRead: true, kvList: kvListAvailable, telegramApi: true, ownerFallback: true },
          degraded: !kvListAvailable,
          warning: kvListAvailable ? null : "KV.list недоступен: новые заказы продолжают приниматься, уведомление отправляется владельцу; дополнительные уведомления сотрудникам и напоминания могут быть ограничены.",
          detail: kvListDetail,
          products: menu.products.length,
          checkedAt: new Date().toISOString()
        }, 200, allowedOrigin);
      } catch (error) {
        return json({
          ok: false,
          dependency: "order-readiness",
          error: "Проверка готовности оформления заказа не пройдена",
          detail: String(error?.message || "Unknown error").slice(0, 180)
        }, 503, allowedOrigin);
      }
    }

    if (url.pathname === "/api/watchdog/repair-webhook" && request.method === "POST") {
      // Private watchdog-only recovery endpoint. The bot token is never returned or logged.
      if (!hasBotBearer(request, env)) {
        return json({ ok: false, error: "Unauthorized" }, 401, allowedOrigin);
      }
      if (!env.WEBHOOK_SECRET) return json({ ok: false, error: "Webhook secret is not configured" }, 503, allowedOrigin);
      try {
        const expectedUrl = "https://broasted-orders-api.j86dkqg8nm.workers.dev/api/telegram-webhook";
        const info = await telegramCall(env, "getWebhookInfo", {});
        let repaired = false;
        if (info.url !== expectedUrl) {
          await telegramCall(env, "setWebhook", {
            url: expectedUrl,
            secret_token: env.WEBHOOK_SECRET,
            allowed_updates: ["message", "callback_query"]
          });
          repaired = true;
        }
        return json({
          ok: true,
          webhookOk: true,
          repaired,
          pendingUpdateCount: Number(info.pending_update_count || 0),
          lastErrorDate: info.last_error_date || null,
          lastErrorMessage: info.last_error_message || null
        }, 200, allowedOrigin);
      } catch (error) {
        const detail = String(error?.message || "Unknown Telegram API error").slice(0, 240);
        return json({ ok: false, error: "Webhook recovery failed", detail }, 502, allowedOrigin);
      }
    }

    if (url.pathname === "/api/setup-webhook" && request.method === "GET") {
      if (!hasBotBearer(request, env)) return json({ ok: false, error: "Unauthorized" }, 401, allowedOrigin);
      if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET) {
        return json({ ok: false, error: "Webhook secrets are not configured" }, 503, allowedOrigin);
      }
      try {
        const expectedUrl = "https://broasted-orders-api.j86dkqg8nm.workers.dev/api/telegram-webhook";
        const configured = await telegramCall(env, "setWebhook", {
          url: expectedUrl,
          secret_token: env.WEBHOOK_SECRET,
          allowed_updates: ["message", "callback_query"]
        });
        const info = await telegramCall(env, "getWebhookInfo", {});
        return json({
          ok: true,
          webhookConfigured: Boolean(configured),
          webhookUrlMatches: info.url === expectedUrl,
          pendingUpdateCount: Number(info.pending_update_count || 0),
          lastErrorDate: info.last_error_date || null,
          lastErrorMessage: info.last_error_message || null,
          allowedUpdates: info.allowed_updates || []
        }, 200, allowedOrigin);
      } catch (error) {
        const detail = String(error?.message || "Unknown Telegram API error").slice(0, 240);
        return json({ ok: false, error: "Telegram could not register the webhook", detail }, 502, allowedOrigin);
      }
    }

    if (url.pathname === "/api/telegram-webhook" && request.method === "POST") {
      return handleTelegramWebhook(request, env);
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(allowedOrigin) });
    }
    if (origin && !configuredOrigins.includes(origin)) return json({ ok: false, error: "Origin not allowed" }, 403, allowedOrigin);

    if (url.pathname === "/api/health" && request.method === "GET") {
      return json({ ok: true, service: "BROASTED API", phoneVerification: Boolean(env.PHONE_BOOK) }, 200, allowedOrigin);
    }

    const menuImageMatch = url.pathname.match(/^\/api\/menu-image\/([A-Za-z0-9_-]+)$/);
    if (menuImageMatch && request.method === "GET") {
      const imageCacheKey = new Request(url.toString(), { method: "GET" });
      const cachedImage = await caches.default.match(imageCacheKey);
      if (cachedImage) return new Response(cachedImage.body, { status: cachedImage.status, headers: cachedImage.headers });
      const productId = menuImageMatch[1];
      let imageData = "";
      let contentType = "image/webp";
      if (env.HISTORY_DB) {
        const row = await env.HISTORY_DB.prepare(
          "SELECT image_data, content_type FROM menu_product_images WHERE product_id = ?"
        ).bind(productId).first();
        if (row) { imageData = row.image_data || ""; contentType = row.content_type || contentType; }
      }
      if (!imageData && env.PHONE_BOOK) {
        imageData = await env.PHONE_BOOK.get("menu-image:" + productId) || "";
        contentType = /^data:(image\/[a-zA-Z0-9.+-]+);base64,/.exec(imageData)?.[1] || "image/webp";
      }
      if (!imageData && !env.HISTORY_DB) {
        const legacyMenu = await env.PHONE_BOOK.get("shared:menu", "json");
        const product = legacyMenu?.products?.find(item => String(item.id) === productId);
        imageData = typeof product?.image === "string" ? product.image : "";
        contentType = /^data:(image\/[a-zA-Z0-9.+-]+);base64,/.exec(imageData)?.[1] || contentType;
      }
      const encoded = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=]+)$/.exec(imageData);
      if (!encoded) return json({ ok: false, error: "Фото не найдено" }, 404, allowedOrigin);
      const binary = atob(encoded[1]);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const imageResponse = new Response(bytes, {
        status: 200,
        headers: { ...corsHeaders(allowedOrigin), "Content-Type": contentType, "Cache-Control": "public, max-age=31536000, s-maxage=31536000, immutable" }
      });
      ctx.waitUntil(caches.default.put(imageCacheKey, imageResponse.clone()));
      return imageResponse;
    }

    if (url.pathname === "/api/menu-images" && request.method === "GET") {
      const version = url.searchParams.get("v") || "1";
      const bundleCacheKey = new Request(url.origin + "/api/menu-images?bundle-cache-v2=" + encodeURIComponent(version), { method: "GET" });
      const cachedBundle = await caches.default.match(bundleCacheKey);
      if (cachedBundle) return new Response(cachedBundle.body, { status: cachedBundle.status, headers: cachedBundle.headers });
      const images = {};
      if (env.HISTORY_DB) {
        const rows = await env.HISTORY_DB.prepare("SELECT product_id, image_data FROM menu_product_images").all();
        for (const row of rows.results || []) { if (row.image_data) images[String(row.product_id)] = row.image_data; }
      }
      if (env.PHONE_BOOK) {
        try {
          const listed = await env.PHONE_BOOK.list({ prefix: "menu-image:", limit: 1000 });
          for (const key of listed.keys || []) {
            const id = String(key.name).slice("menu-image:".length);
            if (!images[id]) {
              const data = await env.PHONE_BOOK.get(key.name);
              if (data) images[id] = data;
            }
          }
        } catch (error) {
          // D1 already supplied the primary image set; KV list quota must not break this endpoint.
          console.warn("BROASTED KV image bundle listing unavailable:", String(error?.message || error).slice(0, 160));
        }
      }
      if (!env.HISTORY_DB && !Object.keys(images).length) {
        const legacyMenu = await env.PHONE_BOOK.get("shared:menu", "json");
        for (const product of legacyMenu?.products || []) { if (typeof product.image === "string" && product.image.startsWith("data:image/")) images[String(product.id)] = product.image; }
      }
      const response = new Response(JSON.stringify({ ok: true, images }), { status: 200, headers: { ...corsHeaders(allowedOrigin), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=31536000, s-maxage=31536000, immutable" } });
      ctx.waitUntil(caches.default.put(bundleCacheKey, response.clone()));
      return response;
    }

    if (url.pathname === "/api/menu-live" && request.method === "GET") {
      if (env.HISTORY_DB) await ensureSharedMenuSchema(env);
      const [meta, legacyStoppedProducts] = await Promise.all([
        env.HISTORY_DB ? env.HISTORY_DB.prepare("SELECT product_stocks_json, stopped_products_json FROM menu_metadata WHERE menu_id = 'shared'").first() : Promise.resolve(null),
        env.HISTORY_DB ? Promise.resolve(null) : env.PHONE_BOOK.get("shared:stoplist", "json")
      ]);
      let stoppedProducts = legacyStoppedProducts || {};
      try { if (meta?.stopped_products_json) stoppedProducts = JSON.parse(meta.stopped_products_json); } catch {}
      let workMode = null;
      if (env.HISTORY_DB) {
        const row = await env.HISTORY_DB.prepare("SELECT value_json FROM app_settings WHERE setting_key = 'work_mode'").first();
        try { workMode = row?.value_json ? JSON.parse(row.value_json) : null; } catch {}
      }
      if (!workMode) { try { workMode = await env.PHONE_BOOK.get("shared:work-mode", "json"); } catch {} }
      let legacyMenu = null;
      if (!env.HISTORY_DB) legacyMenu = await env.PHONE_BOOK.get("shared:menu", "json");
      let productStocks = {};
      try { productStocks = meta?.product_stocks_json ? JSON.parse(meta.product_stocks_json) : (legacyMenu?.productStocks || {}); } catch {}
      return new Response(JSON.stringify({ ok: true, productStocks, stoppedProducts: stoppedProducts || {}, workMode: workMode?.mode || "auto" }), {
        status: 200,
        headers: { ...corsHeaders(allowedOrigin), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store, no-cache, must-revalidate" }
      });
    }

    if (url.pathname === "/api/menu" && request.method === "GET") {
      const cache = caches.default;
      const cacheKey = new Request(url.origin + "/api/menu?edge-cache=v6", { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) return new Response(cached.body, { status: cached.status, headers: cached.headers });
      const menu = await getSharedMenu(env);
      let stoppedProducts = {};
      if (env.HISTORY_DB) {
        try {
          const stopRow = await env.HISTORY_DB.prepare("SELECT stopped_products_json FROM menu_metadata WHERE menu_id='shared'").first();
          const parsedStops = JSON.parse(stopRow?.stopped_products_json || "{}");
          if (!parsedStops || typeof parsedStops !== "object" || Array.isArray(parsedStops)) {
            throw new Error("Invalid D1 stop-list shape");
          }
          stoppedProducts = parsedStops;
        } catch (error) {
          console.error("BROASTED menu stop-list read failed:", String(error?.message || error).slice(0, 160));
          return json({ ok: false, error: "Не удалось проверить доступность позиций. Попробуйте позже." }, 503, allowedOrigin);
        }
      } else {
        try {
          const legacyStops = await env.PHONE_BOOK.get("shared:stoplist", "json");
          stoppedProducts = legacyStops && typeof legacyStops === "object" && !Array.isArray(legacyStops) ? legacyStops : {};
        } catch (error) {
          console.error("BROASTED menu stop-list read failed:", String(error?.message || error).slice(0, 160));
          return json({ ok: false, error: "Не удалось проверить доступность позиций. Попробуйте позже." }, 503, allowedOrigin);
        }
      }
      const workModeRow = env.HISTORY_DB
        ? await env.HISTORY_DB.prepare("SELECT value_json FROM app_settings WHERE setting_key = 'work_mode'").first()
        : null;
      let workMode = null;
      try { workMode = workModeRow?.value_json ? JSON.parse(workModeRow.value_json) : null; } catch {}
      if (!workMode) {
        try { workMode = await env.PHONE_BOOK.get("shared:work-mode", "json"); } catch {}
      }
      workMode = workMode || { mode: "auto" };
      const imageVersion = encodeURIComponent(menu?.updatedAt || "1");
      const products = Array.isArray(menu?.products) ? menu.products.map(product => ({
        ...product,
        image: product.image ? `/api/menu-image/${encodeURIComponent(String(product.id))}?v=${encodeURIComponent(product.imageVersion || imageVersion)}` : ""
      })) : null;
      const payload = { ok: true, products, categories: menu?.categories || null, productStocks: menu?.productStocks || {}, stoppedProducts, workMode: workMode.mode || "auto", workModeUpdatedAt: workMode.updatedAt || null, updatedAt: menu?.updatedAt || null, imagesUpdatedAt: menu?.imagesUpdatedAt || menu?.updatedAt || null };
      const response = new Response(JSON.stringify(payload), {
        status: 200,
        headers: { ...corsHeaders(allowedOrigin), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=30, s-maxage=300" }
      });
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    if ((url.pathname === "/api/admin/work-mode" || url.pathname === "/api/admin/order" || url.pathname === "/api/admin/accept" || url.pathname === "/api/admin/status" || url.pathname === "/api/admin/orders" || url.pathname === "/api/admin/access" || url.pathname === "/api/admin/stock" || url.pathname === "/api/admin/export" || url.pathname === "/api/admin/contacts" || url.pathname === "/api/admin/menu" || url.pathname === "/api/admin/optimize-menu-images" || url.pathname === "/api/admin/cleanup-menu-images" || url.pathname === "/api/admin/delivery-zones" || url.pathname === "/api/admin/stoplist" || url.pathname === "/api/admin/google-drive/connect" || url.pathname === "/api/admin/google-drive/archive" || url.pathname === "/api/admin/google-drive/source-backup" || url.pathname === "/api/admin/google-drive/gar-spb" || url.pathname === "/api/admin/google-drive/list-folder" || url.pathname === "/api/admin/google-drive/inspect-gar-headers") && request.method === "POST") {
      if (!env.BOT_TOKEN || !env.ADMIN_CHAT_ID || !env.PHONE_BOOK) {
        return json({ ok: false, error: "Админ-сервис ещё не настроен" }, 503, allowedOrigin);
      }
      let result;
      try {
        result = await handleAdminApi(request, env, url.pathname);
      } catch (error) {
        console.error("BROASTED admin API failed:", url.pathname, String(error?.message || error).slice(0, 240));
        return json({
          ok: false,
          error: url.pathname === "/api/admin/work-mode"
            ? "Не удалось сохранить режим работы. Проверьте подключение и повторите попытку."
            : "Не удалось выполнить действие. Повторите попытку."
        }, 503, allowedOrigin);
      }
      if (result.status === 200 && ["/api/admin/menu", "/api/admin/stoplist", "/api/admin/work-mode", "/api/admin/stock"].includes(url.pathname)) {
        // Cache invalidation must never turn a successfully saved admin change into a network error.
        try {
          const cacheKey = new Request(url.origin + "/api/menu?edge-cache=v6", { method: "GET" });
          await caches.default.delete(cacheKey);
        } catch (error) {
          console.error("BROASTED menu cache invalidation failed:", String(error?.message || error).slice(0, 180));
        }
      }
      return json(result.data, result.status, allowedOrigin);
    }

    if (url.pathname === "/api/request-phone" && request.method === "POST") {
      if (!env.BOT_TOKEN || !env.PHONE_BOOK) return json({ ok: false, error: "Проверка телефона ещё не настроена на сервере" }, 503, allowedOrigin);
      const parsedBody = await readJsonBodyLimited(request, 16 * 1024);
      if (!parsedBody.ok) return json({ ok: false, error: parsedBody.tooLarge ? "Запрос слишком большой" : "Некорректный запрос" }, parsedBody.tooLarge ? 413 : 400, allowedOrigin);
      const body = parsedBody.value;
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, error: "Некорректный запрос" }, 400, allowedOrigin);
      const user = await verifyTelegramInitData(body.initData, env.BOT_TOKEN);
      if (!user?.id) return json({ ok: false, error: "Откройте приложение через Telegram" }, 401, allowedOrigin);
      const saved = await getVerifiedPhoneRecord(env, user.id);
      const savedProfile = await getCustomerProfile(env, user.id);
      const savedPhone = saved?.phone || savedProfile?.phone || "";
      const savedPhoneDigits = normalizeAdminPhone(savedPhone);
      const hasVerifiedPhone = Boolean(savedPhone && savedPhoneDigits.length >= 10 && savedPhoneDigits.length <= 15);
      if (hasVerifiedPhone) {
        // A verified phone is not the same as a completed customer profile.
        // Return the verified phone silently so the Mini App can finish profile registration.
        return json({ ok: true, verified: true, phone: savedPhone }, 200, allowedOrigin);
      }
      try {
        await telegramCall(env, "sendMessage", {
          chat_id: user.id,
          text: "Для регистрации в BROASTED подтвердите номер телефона. Нажмите кнопку ниже и отправьте свой контакт.",
          reply_markup: {
            keyboard: [[{ text: "📱 Поделиться моим номером", request_contact: true }]],
            resize_keyboard: true,
            one_time_keyboard: false,
            is_persistent: true
          }
        });
      } catch {
        return json({ ok: false, error: "Не удалось написать вам. Сначала откройте чат с @BroastedZakaz_bot и нажмите «Старт», затем повторите." }, 502, allowedOrigin);
      }
      return json({ ok: true, verified: false, message: "Запрос отправлен в чат с ботом" }, 200, allowedOrigin);
    }

    if (url.pathname === "/api/phone-status" && request.method === "POST") {
      if (!env.BOT_TOKEN || !env.PHONE_BOOK) return json({ ok: false, error: "Проверка телефона ещё не настроена на сервере" }, 503, allowedOrigin);
      const parsedBody = await readJsonBodyLimited(request, 16 * 1024);
      if (!parsedBody.ok) return json({ ok: false, error: parsedBody.tooLarge ? "Запрос слишком большой" : "Некорректный запрос" }, parsedBody.tooLarge ? 413 : 400, allowedOrigin);
      const body = parsedBody.value;
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, error: "Некорректный запрос" }, 400, allowedOrigin);
      const user = await verifyTelegramInitData(body.initData, env.BOT_TOKEN);
      if (!user?.id) return json({ ok: false, error: "Откройте приложение через Telegram" }, 401, allowedOrigin);
      const saved = await getVerifiedPhoneRecord(env, user.id);
      const profile = await getCustomerProfile(env, user.id);
      const phone = saved?.phone || profile?.phone || null;
      const digits = normalizeAdminPhone(phone);
      const verified = Boolean(phone && digits.length >= 10 && digits.length <= 15 &&
        (saved?.verified || profile?.phoneVerified || saved?.phone || profile?.phone));
      return json({ ok: true, verified, phone: verified ? phone : null }, 200, allowedOrigin);
    }

    if (url.pathname === "/api/customer/delete-profile" && request.method === "POST") {
      if (!env.BOT_TOKEN || !env.PHONE_BOOK || !env.HISTORY_DB) return json({ ok: false, error: "Сервис профилей временно недоступен" }, 503, allowedOrigin);
      const parsedBody = await readJsonBodyLimited(request, 16 * 1024);
      if (!parsedBody.ok) return json({ ok: false, error: parsedBody.tooLarge ? "Запрос слишком большой" : "Некорректный запрос" }, parsedBody.tooLarge ? 413 : 400, allowedOrigin);
      const body = parsedBody.value;
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, error: "Некорректный запрос" }, 400, allowedOrigin);
      const user = await verifyTelegramInitData(body.initData, env.BOT_TOKEN);
      if (!user?.id) return json({ ok: false, error: "Откройте приложение через Telegram" }, 401, allowedOrigin);
      const userId = String(user.id);
      const activeOrder = await env.HISTORY_DB.prepare(
        "SELECT order_id, status FROM orders WHERE telegram_id = ? AND status NOT IN ('completed', 'cancelled') LIMIT 1"
      ).bind(userId).first();
      if (activeOrder) {
        return json({ ok: false, error: "Удалить аккаунт сейчас нельзя: у вас есть незавершённый заказ. После его выдачи или отмены удаление станет доступно. Если нужно решить вопрос с заказом, свяжитесь с заведением: +7 (911) 922-63-36." }, 409, allowedOrigin);
      }
      const now = new Date().toISOString();
      let cleanup;
      try {
        cleanup = await purgeCustomerPersonalData(env, userId, now);
      } catch (error) {
        console.error("BROASTED profile deletion failed:", String(error?.name || "Error"), String(error?.message || ""));
        return json({ ok: false, error: error?.message || "Не удалось удалить профиль. Попробуйте позже." }, 500, allowedOrigin);
      }
      let notificationSent = false;
      try {
        const telegramResponse = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendMessage", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: userId,
            text: "Профиль BROASTED и история заказов удалены из основной базы приложения. Заказы, ранее сохранённые в отдельном архиве Google Диска, остаются в архиве."
          })
        });
        notificationSent = telegramResponse.ok;
      } catch (error) {
        console.error("Profile deletion notification failed:", String(error?.name || "Error"));
      }
      return json({ ok: true, deletedOrders: cleanup.deletedOrders, notificationSent, kvCleanupComplete: cleanup.kvCleanupComplete }, 200, allowedOrigin);
    }

    if (url.pathname === "/api/customer/profile" && request.method === "POST") {
      if (!env.BOT_TOKEN || !env.PHONE_BOOK) return json({ ok: false, error: "Сервис профилей не настроен" }, 503, allowedOrigin);
      const parsedBody = await readJsonBodyLimited(request, 16 * 1024);
      if (!parsedBody.ok) return json({ ok: false, error: parsedBody.tooLarge ? "Запрос слишком большой" : "Некорректный запрос" }, parsedBody.tooLarge ? 413 : 400, allowedOrigin);
      const body = parsedBody.value;
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, error: "Некорректный запрос" }, 400, allowedOrigin);
      const user = await verifyTelegramInitData(body.initData, env.BOT_TOKEN);
      if (!user?.id) return json({ ok: false, error: "Откройте приложение через Telegram" }, 401, allowedOrigin);
      let profile = await getCustomerProfile(env, user.id);
      const verifiedContact = await getVerifiedPhoneRecord(env, user.id);
      const savedPhone = profile?.phone || verifiedContact?.phone || "";
      const savedPhoneDigits = normalizeAdminPhone(savedPhone);
      const hasVerifiedPhone = Boolean(savedPhone && savedPhoneDigits.length >= 10 && savedPhoneDigits.length <= 15 &&
        (verifiedContact?.verified || profile?.phoneVerified || profile?.phone));
      if (body.name !== undefined) {
        const name = String(body.name || "").trim().slice(0, 80);
        const phone = savedPhone;
        const digits = phone.replace(/\D/g, "");
        if (name.length < 2) return json({ ok: false, error: "Укажите имя не короче двух символов" }, 400, allowedOrigin);
        if (digits.length < 10 || digits.length > 15 || !hasVerifiedPhone) {
          return json({ ok: false, error: "Сначала подтвердите номер телефона через Telegram" }, 403, allowedOrigin);
        }
        profile = {
          telegramId: String(user.id),
          name,
          phone,
          phoneVerified: true,
          createdAt: profile?.createdAt || new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        await saveCustomerData(env, user.id, verifiedContact, profile);
      }
      return json({
        ok: true,
        profile: (profile || savedPhone) ? { name: profile?.name || "", phone: savedPhone } : null,
        verified: hasVerifiedPhone,
        phone: hasVerifiedPhone ? savedPhone : null
      }, 200, allowedOrigin);
    }

    if (url.pathname === "/api/customer/orders" && request.method === "POST") {
      if (!env.BOT_TOKEN || !env.PHONE_BOOK) return json({ ok: false, error: "Сервис заказов не настроен" }, 503, allowedOrigin);
      const parsedBody = await readJsonBodyLimited(request, 16 * 1024);
      if (!parsedBody.ok) return json({ ok: false, error: parsedBody.tooLarge ? "Запрос слишком большой" : "Некорректный запрос" }, parsedBody.tooLarge ? 413 : 400, allowedOrigin);
      const body = parsedBody.value;
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, error: "Некорректный запрос" }, 400, allowedOrigin);
      const user = await verifyTelegramInitData(body.initData, env.BOT_TOKEN);
      if (!user?.id) return json({ ok: false, error: "Откройте приложение через Telegram" }, 401, allowedOrigin);
      const orders = [];
      const requestedIds = Array.isArray(body.orderIds) ? body.orderIds.map(value => String(value)).filter(value => /^[A-Z0-9-]{4,40}$/.test(value)).slice(0, 100) : [];
      for (const requestedId of requestedIds) {
        try {
          const marker = await env.PHONE_BOOK.get("order-status:" + String(user.id) + ":" + requestedId, "json");
          if (marker) orders.push(marker);
        } catch {}
      }
      const addStatus = order => {
        if (!order?.orderId || orders.some(item => String(item.orderId) === String(order.orderId))) return;
        orders.push({ orderId: String(order.orderId), status: order.status || "pending", statusUpdatedAt: order.statusUpdatedAt || order.createdAt || null, statusHistory: Array.isArray(order.statusHistory) ? order.statusHistory.map(event => ({ status: String(event.status || ""), at: event.at || null })) : [] });
      };
      if (env.HISTORY_DB) {
        try {
          const result = await env.HISTORY_DB.prepare("SELECT order_json FROM orders WHERE telegram_id = ? ORDER BY created_at DESC LIMIT 1000").bind(String(user.id)).all();
          for (const row of result.results || []) { try { addStatus(JSON.parse(row.order_json)); } catch {} }
        } catch (d1Error) { console.warn("BROASTED customer order status lookup failed:", String(d1Error?.name || "D1Error")); }
        try {
          const listed = await env.PHONE_BOOK.list({ prefix: "order-fallback:", limit: 1000 });
          for (const entry of listed.keys || []) { const order = await env.PHONE_BOOK.get(entry.name, "json"); if (order && String(order.telegramId) === String(user.id)) addStatus(order); }
        } catch (kvError) { console.warn("BROASTED customer fallback status lookup unavailable:", String(kvError?.name || "KVError")); }
      } else {
        let ids = await env.PHONE_BOOK.get("customer:orders:" + String(user.id), "json");
        if (!Array.isArray(ids)) { const legacyIds = await env.PHONE_BOOK.get("orders:index", "json"); ids = (Array.isArray(legacyIds) ? legacyIds : []).filter(Boolean); }
        for (const id of ids.slice(-1000).reverse()) { const order = await env.PHONE_BOOK.get("order:" + String(id), "json"); if (order && String(order.telegramId || "") === String(user.id)) addStatus(order); }
      }
      return json({ ok: true, orders }, 200, allowedOrigin);
    }
    if (url.pathname !== "/api/orders" || request.method !== "POST") {
      return json({ ok: false, error: "Not found" }, 404, allowedOrigin);
    }
    if (!env.BOT_TOKEN || !env.ADMIN_CHAT_ID || !env.PHONE_BOOK) {
      return json({ ok: false, error: "Сервис заказов ещё не настроен" }, 503, allowedOrigin);
    }

    const parsedBody = await readJsonBodyLimited(request, MAX_ORDER_REQUEST_BYTES);
    if (!parsedBody.ok) {
      return json({ ok: false, error: parsedBody.tooLarge ? "Заказ слишком большой. Уменьшите количество данных и повторите попытку." : "Некорректные данные заказа" }, parsedBody.tooLarge ? 413 : 400, allowedOrigin);
    }
    const body = parsedBody.value;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ ok: false, error: "Некорректные данные заказа" }, 400, allowedOrigin);
    }
    const idempotencyKey = String(body.idempotencyKey || "").trim();
    if (!/^[A-Za-z0-9_-]{16,100}$/.test(idempotencyKey)) {
      return json({ ok: false, error: "Не удалось подтвердить попытку оформления. Обновите приложение и повторите заказ." }, 400, allowedOrigin);
    }
    // BROASTED is currently in an explicit demo-payment phase. Never accept an order
    // through the API unless the customer has passed the visible demo confirmation step.
    if (body.demoPaymentConfirmed !== true || body.paymentMode !== "demo") {
      return json({ ok: false, error: "Сначала завершите тестовую оплату. Деньги не списываются." }, 402, allowedOrigin);
    }
    const user = await verifyTelegramInitData(body.initData, env.BOT_TOKEN);
    if (!user || !user.id) {
      return json({ ok: false, error: "Откройте приложение через Telegram и попробуйте снова" }, 401, allowedOrigin);
    }
    const verifiedContact = await getVerifiedPhoneRecord(env, user.id);
    const customerProfile = await getCustomerProfile(env, user.id);
    const verifiedPhone = verifiedContact?.phone || (customerProfile?.phoneVerified ? customerProfile.phone : "");
    const verifiedPhoneDigits = normalizeAdminPhone(verifiedPhone);
    if (!verifiedPhone || verifiedPhoneDigits.length < 10 || verifiedPhoneDigits.length > 15) {
      return json({ ok: false, error: "Сначала подтвердите свой номер через Telegram" }, 403, allowedOrigin);
    }
    // The checkout phone is locked: orders always use the Telegram-verified contact.
    const customer = String(body.customer || customerProfile?.name || "").trim().slice(0, 80);
    const phone = verifiedPhone;
    const comment = String(body.comment || "").trim().slice(0, 500);
    const mode = body.mode === "delivery" ? "delivery" : (body.mode === "pickup" ? "pickup" : "");
    if (!mode) return json({ ok: false, error: "Выберите способ получения заказа." }, 400, allowedOrigin);
    let address = "";
    let deliveryPoint = null;
    let deliveryDetails = null;
    if (mode === "delivery") {
      const input = body.deliveryAddress && typeof body.deliveryAddress === "object" ? body.deliveryAddress : {};
      const street = String(input.street || "").trim().slice(0, 120);
      const house = String(input.house || "").trim().slice(0, 40);
      let lat = Number(body.deliveryPoint?.lat);
      let lon = Number(body.deliveryPoint?.lon);
      let verifiedManualAddress = null;
      if (!street || !house) return json({ ok: false, error: "Укажите улицу и номер дома." }, 400, allowedOrigin);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 59.5 || lat > 60.5 || lon < 29 || lon > 31) {
        return json({ ok: false, error: "Укажите корректную точку доставки в Санкт-Петербурге." }, 400, allowedOrigin);
      }
      if (!env.HISTORY_DB) return json({ ok: false, error: "Проверка зоны доставки временно недоступна." }, 503, allowedOrigin);
      let zoneSetting;
      try {
        zoneSetting = await env.HISTORY_DB.prepare("SELECT value_json FROM app_settings WHERE setting_key = 'delivery_zones'").first();
      } catch (error) {
        console.error("BROASTED delivery-zone read failed:", String(error?.message || error).slice(0, 160));
        return json({ ok: false, error: "Не удалось проверить зону доставки. Попробуйте ещё раз." }, 503, allowedOrigin);
      }
      let zones = [];
      try {
        const saved = zoneSetting?.value_json ? JSON.parse(zoneSetting.value_json) : null;
        zones = Array.isArray(saved?.zones) ? saved.zones : [];
      } catch {}
      if (!zones.length) return json({ ok: false, error: "Зона доставки ещё не настроена." }, 409, allowedOrigin);
      // Revalidate stored GeoJSON at checkout as a fail-closed guard against
      // legacy, corrupted, or manually modified settings bypassing admin validation.
      const validZones = zones.filter(zone => isValidDeliveryGeometry(zone?.geometry || zone));
      if (!validZones.length) return json({ ok: false, error: "Настройки зоны доставки некорректны. Свяжитесь с рестораном." }, 503, allowedOrigin);
      const point = [lon, lat];
      const inside = validZones.some(zone => deliveryPointInGeometry(point, zone?.geometry || zone));
      if (!inside) return json({ ok: false, error: "Этот адрес находится за пределами зоны доставки." }, 422, allowedOrigin);
      const validAddressProof = await verifyDeliveryProof(env, input.deliveryProof, user.id, street, house, lat, lon);
      if (!validAddressProof) return json({ ok: false, error: "Повторно подтвердите адрес на карте. Проверка адреса устарела или не совпадает с выбранным домом." }, 422, allowedOrigin);
      deliveryPoint = { lat, lon };
      const corpus = String(input.corpus || "").trim().slice(0, 24);
      const structure = String(input.structure || "").trim().slice(0, 24);
      const buildingPartPattern = /^[0-9А-Яа-яA-Za-z./-]{1,24}$/;
      if ([corpus, structure].some(value => value && !buildingPartPattern.test(value))) {
        return json({ ok: false, error: "Корпус и строение могут содержать цифры, буквы, точку, дефис или дробь." }, 400, allowedOrigin);
      }
      const entrance = String(input.entrance || "").trim().slice(0, 24);
      const floor = String(input.floor || "").trim().slice(0, 24);
      const apartment = String(input.apartment || "").trim().slice(0, 24);
      const numericDetailPattern = /^\d+[А-Яа-яA-Za-z]?$/;
      if ([entrance, floor, apartment].some(value => value && !numericDetailPattern.test(value))) {
        return json({ ok: false, error: "Парадная, этаж и квартира должны содержать цифры; в конце можно добавить одну букву." }, 400, allowedOrigin);
      }
      deliveryDetails = {
        street, house, corpus, structure, entrance, floor, apartment,
        comment: String(input.comment || "").trim().slice(0, 300)
      };
      address = [street, "дом " + house,
        deliveryDetails.corpus ? "корпус " + deliveryDetails.corpus : "",
        deliveryDetails.structure ? "строение " + deliveryDetails.structure : "",
        deliveryDetails.entrance ? "парадная " + deliveryDetails.entrance : "",
        deliveryDetails.floor ? "этаж " + deliveryDetails.floor : "",
        deliveryDetails.apartment ? "кв. " + deliveryDetails.apartment : ""
      ].filter(Boolean).join(", ").slice(0, 500);
    }

    // Enforce the restaurant schedule on the server, not only in the customer's
    // already-open Mini App. The admin's shared work mode is stored in D1.
    let sharedWorkMode = null;
    if (env.HISTORY_DB) {
      try {
        const workModeRow = await env.HISTORY_DB.prepare(
          "SELECT value_json FROM app_settings WHERE setting_key = 'work_mode'"
        ).first();
        sharedWorkMode = workModeRow?.value_json ? JSON.parse(workModeRow.value_json) : null;
      } catch (error) {
        console.error("BROASTED order work-mode lookup failed:", String(error?.message || error).slice(0, 180));
        return json({ ok: false, error: "Не удалось проверить режим работы ресторана. Попробуйте ещё раз." }, 503, allowedOrigin);
      }
    } else {
      try { sharedWorkMode = await env.PHONE_BOOK.get("shared:work-mode", "json"); } catch {}
    }
    const workMode = ["auto", "open", "closed"].includes(sharedWorkMode?.mode)
      ? sharedWorkMode.mode
      : "auto";
    const clockParts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Moscow",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23"
    }).formatToParts(new Date());
    const currentMinutes = Number(clockParts.find(part => part.type === "hour").value) * 60
      + Number(clockParts.find(part => part.type === "minute").value);
    const restaurantOpen = workMode === "open"
      || (workMode === "auto" && currentMinutes >= 690 && currentMinutes < 1350);
    if (!restaurantOpen) {
      return json({ ok: false, error: "Ресторан уже закрыт. Приём заказов возобновится в 11:30 по московскому времени." }, 409, allowedOrigin);
    }

    const pickupTime = String(body.pickupTime || "ASAP").trim();
    if (pickupTime !== "ASAP") {
      const match = pickupTime.match(/^(\d{2}):(\d{2})$/);
      if (!match) return json({ ok: false, error: "Выберите корректное время приготовления." }, 400, allowedOrigin);
      const hour = Number(match[1]), minute = Number(match[2]);
      const requestedMinutes = hour * 60 + minute;
      if (hour > 23 || minute > 59 || requestedMinutes > 1350) {
        return json({ ok: false, error: "Время приготовления не может быть позже 22:30." }, 400, allowedOrigin);
      }
      if (requestedMinutes < currentMinutes + 10) {
        return json({ ok: false, error: "Выберите время минимум через 10 минут от текущего момента." }, 400, allowedOrigin);
      }
    }
    if (!customer || !phone) {
      return json({ ok: false, error: "Заполните имя и телефон" }, 400, allowedOrigin);
    }
    if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 20) {
      return json({ ok: false, error: "Корзина пуста или содержит слишком много позиций" }, 400, allowedOrigin);
    }

    const items = [];
    let total = 0;
    const sharedMenu = await getSharedMenu(env);
    const menuCatalog = Object.fromEntries((sharedMenu?.products || []).map(p => [String(p.id), { name: String(p.n || ""), price: Number(p.p) || 0 }]));
    const liveStocks = sharedMenu?.productStocks && typeof sharedMenu.productStocks === "object" ? sharedMenu.productStocks : {};
    let liveStops = {};
    try {
      await ensureSharedMenuSchema(env);
      const stopRow = await env.HISTORY_DB.prepare("SELECT stopped_products_json FROM menu_metadata WHERE menu_id='shared'").first();
      liveStops = JSON.parse(stopRow?.stopped_products_json || "{}");
    } catch (error) {
      console.error("BROASTED stop-list read failed:", String(error?.message || error).slice(0, 160));
      return json({ ok: false, error: "Не удалось проверить доступность позиций. Попробуйте позже." }, 503, allowedOrigin);
    }
    const requestedQuantities = {};
    for (const row of body.items) {
      const id = String(row.id);
      const qty = Number(row.qty);
      const product = menuCatalog[id];
      if (!product || !Number.isInteger(qty) || qty < 1 || qty > 20) {
        return json({ ok: false, error: "В заказе обнаружена некорректная позиция" }, 400, allowedOrigin);
      }
      const stopEntry = liveStops[id];
      if (stopEntry && (!stopEntry.until || Number(stopEntry.until) > Date.now())) {
        return json({ ok: false, error: "Позиция «" + product.name + "» сейчас недоступна. Обновите меню." }, 409, allowedOrigin);
      }
      requestedQuantities[id] = (requestedQuantities[id] || 0) + qty;
      const stock = liveStocks[id];
      if (Number.isInteger(stock) && requestedQuantities[id] > stock) {
        return json({ ok: false, error: "Позиция «" + product.name + "»: доступно только " + stock + " шт. Обновите корзину." }, 409, allowedOrigin);
      }
      items.push({ id, ...product, qty });
      total += product.price * qty;
    }

    if (!env.HISTORY_DB) return json({ ok: false, error: "Защита от повторного заказа временно недоступна. Попробуйте позже." }, 503, allowedOrigin);
    const requestFingerprint = JSON.stringify({ telegramId: String(user.id), customer, phone, address, comment, mode, pickupTime, deliveryPoint, items, total });
    const requestHash = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(requestFingerprint))));
    const orderId = "BR-" + crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
    const claimNow = Date.now();
    try {
      await env.HISTORY_DB.prepare("CREATE TABLE IF NOT EXISTS order_idempotency (telegram_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, order_id TEXT NOT NULL, request_hash TEXT NOT NULL, created_at TEXT NOT NULL, lease_until INTEGER NOT NULL, order_saved INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (telegram_id, idempotency_key))").run();
      await env.HISTORY_DB.prepare("CREATE TABLE IF NOT EXISTS order_creation_limits (telegram_id TEXT PRIMARY KEY NOT NULL, window_start INTEGER NOT NULL, order_count INTEGER NOT NULL DEFAULT 0)").run();
      const inserted = await env.HISTORY_DB.prepare("INSERT OR IGNORE INTO order_idempotency (telegram_id,idempotency_key,order_id,request_hash,created_at,lease_until) VALUES (?,?,?,?,?,?)")
        .bind(String(user.id), idempotencyKey, orderId, requestHash, new Date(claimNow).toISOString(), claimNow + 120000).run();
      if (Number(inserted.meta?.changes || 0) !== 1) {
        const existing = await env.HISTORY_DB.prepare("SELECT order_id,request_hash,lease_until,order_saved FROM order_idempotency WHERE telegram_id=? AND idempotency_key=?")
          .bind(String(user.id), idempotencyKey).first();
        if (!existing || String(existing.request_hash) !== requestHash) return json({ ok: false, error: "Ключ оформления уже использован для другого состава заказа. Начните оформление заново." }, 409, allowedOrigin);
        const existingOrder = await getOrder(env, String(existing.order_id), true);
        if (existingOrder) return json({ ok: true, duplicate: true, pendingNotification: !existingOrder.adminNotificationSentAt, orderId: String(existing.order_id), total: existingOrder.total }, 200, allowedOrigin);
        if (Number(existing.order_saved || 0) === 1) return json({ ok: true, duplicate: true, orderId: String(existing.order_id) }, 200, allowedOrigin);
        if (Number(existing.lease_until || 0) > claimNow) return json({ ok: false, processing: true, error: "Этот заказ уже обрабатывается. Подождите несколько секунд и повторите проверку." }, 409, allowedOrigin);
        const reclaimed = await env.HISTORY_DB.prepare("UPDATE order_idempotency SET order_id=?,created_at=?,lease_until=? WHERE telegram_id=? AND idempotency_key=? AND request_hash=? AND lease_until<=?")
          .bind(orderId, new Date(claimNow).toISOString(), claimNow + 120000, String(user.id), idempotencyKey, requestHash, claimNow).run();
        if (Number(reclaimed.meta?.changes || 0) !== 1) return json({ ok: false, processing: true, error: "Этот заказ уже обрабатывается. Подождите несколько секунд и повторите проверку." }, 409, allowedOrigin);
      }
      const rateWindowStart = Math.floor(claimNow / 60000) * 60000;
      const rateLimit = await env.HISTORY_DB.prepare(
        "INSERT INTO order_creation_limits (telegram_id,window_start,order_count) VALUES (?,?,1) " +
        "ON CONFLICT(telegram_id) DO UPDATE SET " +
        "window_start=CASE WHEN order_creation_limits.window_start=excluded.window_start THEN order_creation_limits.window_start ELSE excluded.window_start END, " +
        "order_count=CASE WHEN order_creation_limits.window_start=excluded.window_start THEN order_creation_limits.order_count+1 ELSE 1 END " +
        "WHERE order_creation_limits.window_start<>excluded.window_start OR order_creation_limits.order_count<? " +
        "RETURNING order_count"
      ).bind(String(user.id), rateWindowStart, MAX_NEW_ORDERS_PER_MINUTE).first();
      if (!rateLimit) {
        await env.HISTORY_DB.prepare("DELETE FROM order_idempotency WHERE telegram_id=? AND idempotency_key=? AND order_id=?")
          .bind(String(user.id), idempotencyKey, orderId).run();
        return json({ ok: false, error: "Слишком много новых заказов за короткое время. Подождите минуту и попробуйте снова." }, 429, allowedOrigin);
      }
    } catch (error) {
      console.error("BROASTED idempotency claim failed:", String(error?.message || error).slice(0, 180));
      return json({ ok: false, error: "Не удалось защитить заказ от повторной отправки. Попробуйте позже." }, 503, allowedOrigin);
    }
    const releaseIdempotencyClaim = async () => {
      try { await env.HISTORY_DB.prepare("DELETE FROM order_idempotency WHERE telegram_id=? AND idempotency_key=? AND order_id=?").bind(String(user.id), idempotencyKey, orderId).run(); }
      catch (error) { console.warn("BROASTED idempotency claim cleanup deferred:", String(error?.message || error).slice(0, 120)); }
    };
    const lines = items.map(item =>
      "• " + escapeHtml(item.name) + " × " + item.qty + " — " + (item.price * item.qty).toLocaleString("ru-RU") + " ₽"
    ).join("\n");
    const message = [
      "🍗 <b>НОВЫЙ ЗАКАЗ BROASTED</b>",
      "Номер: <b>" + orderId + "</b>",
      "",
      lines,
      "",
      "Итого: <b>" + total.toLocaleString("ru-RU") + " ₽</b>",
      "Получение: <b>" + (mode === "pickup" ? "Самовывоз" : "Доставка") + "</b>",
      pickupTime === "ASAP" ? "Желаемое время получения: <b>Как можно скорее</b>" : "Желаемое время получения: <b>к " + escapeHtml(pickupTime) + "</b>",
      mode === "delivery"
        ? (deliveryPoint ? "Адрес: <a href=\"https://yandex.ru/maps/?pt=" + encodeURIComponent(deliveryPoint.lon + "," + deliveryPoint.lat) + "&amp;z=17&amp;l=map\">" + escapeHtml(address) + "</a>" : "Адрес: " + escapeHtml(address))
        : "Адрес самовывоза: ул. Крыленко, 1АБ",
      "Имя: " + escapeHtml(customer),
      "Телефон: " + escapeHtml(phone),
      comment ? "Комментарий: " + escapeHtml(comment) : "",
      "",
      "Telegram ID клиента: " + user.id
    ].filter(Boolean).join("\n");

    // Orders placed with any phone number registered in the admin panel
    // (including the owner's verified phone) are retained for one hour.
    // They remain normal orders: visible in the admin panel and accept-able.
    const orderPhoneDigits = normalizeAdminPhone(phone);
    const ownerContact = await getVerifiedPhoneRecord(env, String(env.ADMIN_CHAT_ID));
    const isOwnerPhone =
      orderPhoneDigits !== "" &&
      orderPhoneDigits === normalizeAdminPhone(ownerContact?.phone);
    const isListedAdminPhone = orderPhoneDigits !== "" &&
      Boolean(await env.PHONE_BOOK.get("admin-phone:" + orderPhoneDigits));
    const isAdminTestOrder = isOwnerPhone || isListedAdminPhone;

    const orderUrl = "https://t.me/BroastedZakaz_bot?startapp=order_" + orderId;
    const adminChatIds = await getAdminChatIds(env);
    const messageTargets = [];
    const stockToReserve = Object.entries(requestedQuantities)
      .filter(([id]) => Number.isInteger(liveStocks[id]))
      .map(([productId, qty]) => ({ productId, qty }));
    const stockReservations = stockToReserve;
    const orderRecord = {
      orderId, status: "pending", createdAt: new Date().toISOString(),
      telegramId: String(user.id), statusHistory: [],
      chatId: null, messageId: null, messageTargets,
      adminChatIds, message, orderUrl, customer, phone, address, comment, mode, pickupTime, deliveryPoint, deliveryDetails, items, total,
      stockReservations, stockReleased: false,
      adminNotificationSentAt: null, adminNotificationAttempts: 0,
      adminNotificationPendingChatIds: [...adminChatIds],
      customerOrderNotificationSentAt: null, customerOrderNotificationAttempts: 0,
      lastReminderAt: Date.now(), reminderCount: 0,
      expiresAt: isAdminTestOrder ? new Date(Date.now() + 60 * 60 * 1000).toISOString() : null
    };
    // Product availability, tracked-stock reservation and order persistence
    // share one D1 transaction, so a concurrent stop-list change cannot race checkout.
    try {
      const saved = await saveOrderWithStockReservation(
        env, orderRecord, stockReservations, user.id, idempotencyKey, Object.keys(requestedQuantities)
      );
      if (saved === null) {
        await releaseIdempotencyClaim();
        return json({ ok: false, error: "Одна из позиций только что стала недоступна или изменился остаток. Обновите меню и повторите заказ." }, 409, allowedOrigin);
      }
    } catch (error) {
      // Keep the idempotency claim after an ambiguous D1 batch failure. The
      // transaction may have committed even if the response was lost; a retry
      // with the same key must discover that order instead of creating a duplicate.
      console.error("BROASTED order persistence outcome is uncertain; retaining idempotency claim:", String(error?.message || error).slice(0, 180));
      return json({
        ok: false,
        processing: true,
        error: "Не удалось подтвердить результат сохранения заказа. Не создавайте новый заказ: повторная проверка восстановит результат автоматически."
      }, 503, allowedOrigin);
    }

    await notifyCustomerOrderCreated(env, orderRecord).catch(error =>
      console.error("BROASTED customer order notification state save deferred:", String(error?.message || error).slice(0, 180))
    );
    const pendingAdminIds = [...adminChatIds];
    for (const chatId of adminChatIds) {
      let sentMessage;
      try {
        sentMessage = await telegramCall(env, "sendMessage", {
          chat_id: chatId, text: message + "\n\n⏳ <b>ОЖИДАЕТ ПРИНЯТИЯ</b>",
          parse_mode: "HTML", disable_web_page_preview: true,
          reply_markup: orderKeyboard(orderId, orderUrl, "pending", mode)
        });
      } catch (error) {
        console.warn("BROASTED initial admin notification failed:", String(error?.message || error).slice(0, 180));
        continue;
      }
      const target = { chatId: String(chatId), messageId: sentMessage.message_id };
      messageTargets.push(target);
      const pendingIndex = pendingAdminIds.indexOf(String(chatId));
      if (pendingIndex >= 0) pendingAdminIds.splice(pendingIndex, 1);
      const updates = {
        messageTargets: [...messageTargets],
        adminNotificationPendingChatIds: [...pendingAdminIds],
        adminNotificationAttempts: 1
      };
      if (String(chatId) === String(env.ADMIN_CHAT_ID)) {
        updates.chatId = target.chatId; updates.messageId = target.messageId;
        updates.adminNotificationSentAt = new Date().toISOString(); updates.lastReminderAt = Date.now();
      }
      await saveOrderNotificationState(env, orderId, updates,
        String(chatId) === String(env.ADMIN_CHAT_ID) ? ["lastAdminNotificationError"] : []);
    }
    const ownerTarget = messageTargets.find(target => target.chatId === String(env.ADMIN_CHAT_ID));
    if (!ownerTarget) {
      await saveOrderNotificationState(env, orderId, {
        messageTargets, adminNotificationPendingChatIds: [...pendingAdminIds],
        adminNotificationAttempts: 1,
        lastAdminNotificationError: "Telegram пока не подтвердил доставку уведомления владельцу"
      });
      return json({ ok: false, pendingNotification: true, orderId, error: "Заказ сохранён, но Telegram пока не подтвердил доставку уведомления владельцу. Не отправляйте заказ повторно: бот повторит попытку автоматически." }, 502, allowedOrigin);
    }
    if (!env.HISTORY_DB) {
      try {
        const orderIndex = await env.PHONE_BOOK.get("orders:index", "json");
        const nextOrderIndex = Array.isArray(orderIndex) ? orderIndex : [];
        if (!nextOrderIndex.includes(orderId)) nextOrderIndex.push(orderId);
        await env.PHONE_BOOK.put("orders:index", JSON.stringify(nextOrderIndex.slice(-5000)));
        const customerIndexKey = "customer:orders:" + String(user.id);
        let customerIndex = await env.PHONE_BOOK.get(customerIndexKey, "json");
        if (!Array.isArray(customerIndex)) {
          customerIndex = [];
          for (const legacyId of nextOrderIndex) {
            const legacyOrder = await env.PHONE_BOOK.get("order:" + String(legacyId), "json");
            if (legacyOrder && String(legacyOrder.telegramId || "") === String(user.id)) customerIndex.push(String(legacyId));
          }
        }
        if (!customerIndex.includes(orderId)) customerIndex.push(orderId);
        await env.PHONE_BOOK.put(customerIndexKey, JSON.stringify(customerIndex.slice(-CUSTOMER_ORDER_INDEX_LIMIT)));
      } catch (error) {
        console.warn("BROASTED order KV indexes skipped:", String(error?.message || error).slice(0, 180));
      }
      return json({ ok: true, orderId, total, ephemeral: false }, 200, allowedOrigin);
    }
    return json({ ok: true, orderId, total, ephemeral: false }, 200, allowedOrigin);
  },

  async scheduled(controller, env, ctx) {
    if (!env.PHONE_BOOK || !env.BOT_TOKEN) return;
    const now = Date.now();
    await processSourceBackupRequest(env);
    // One-shot isolated restore drill, explicitly armed through KV; never targets production D1.
    if (env.RESTORE_DRILL_DB && await env.PHONE_BOOK.get("google-drive:restore-drill-request") === "run") {
      await env.PHONE_BOOK.put("google-drive:restore-drill-request", "running", { expirationTtl: 3600 });
      try {
        const drill = await googleDriveD1RestoreDrill(env);
        await env.PHONE_BOOK.put("google-drive:restore-drill-result", JSON.stringify({ at: new Date().toISOString(), ...drill }), { expirationTtl: 30 * 86400 });
      } catch (error) {
        await env.PHONE_BOOK.put("google-drive:restore-drill-result", JSON.stringify({ at: new Date().toISOString(), verified: false, error: String(error?.message || error).slice(0, 500) }), { expirationTtl: 30 * 86400 });
      } finally {
        await env.PHONE_BOOK.delete("google-drive:restore-drill-request");
      }
    }
    // Daily encrypted full D1 snapshot to the existing Google Drive connection.
    if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.HISTORY_DB && env.PHONE_BOOK) {
      try {
        const refreshTokenRow = await env.HISTORY_DB.prepare("SELECT 1 AS connected FROM google_drive_oauth WHERE key = ?").bind("refresh-token").first();
        const refreshTokenFallback = refreshTokenRow ? null : await env.PHONE_BOOK.get("google-drive:refresh-token", "json");
        if (refreshTokenRow || refreshTokenFallback) {
          const lastSuccessRaw = await env.PHONE_BOOK.get("google-drive:d1-backup-last-success", "json");
          const lastSuccessAt = Date.parse(String(lastSuccessRaw?.at || ""));
          const lastAttemptAt = Number(await env.PHONE_BOOK.get("google-drive:d1-backup-last-attempt") || 0);
          if ((!Number.isFinite(lastSuccessAt) || now - lastSuccessAt >= 24 * 60 * 60 * 1000) && now - lastAttemptAt >= 60 * 60 * 1000) {
            await env.PHONE_BOOK.put("google-drive:d1-backup-last-attempt", String(now), { expirationTtl: 7 * 86400 });
            try {
              const backup = await googleDriveD1Backup(env);
              await env.PHONE_BOOK.put("google-drive:d1-backup-last-error", "", { expirationTtl: 60 });
              console.log("BROASTED daily D1 backup verified:", JSON.stringify({
                name: backup.name, sizeBytes: backup.sizeBytes, tables: backup.tableCount, rows: backup.rowCount,
                sha256: backup.sha256, cleanupErrors: backup.cleanupErrors.length
              }));
            } catch (backupError) {
              const message = String(backupError?.message || backupError).slice(0, 400);
              await env.PHONE_BOOK.put("google-drive:d1-backup-last-error", JSON.stringify({
                at: new Date().toISOString(), message
              }), { expirationTtl: 30 * 86400 });
              console.error("BROASTED daily D1 backup failed:", message);
              await googleDriveNotifyD1BackupFailure(env, backupError);
            }
          }
        }
      } catch (backupScheduleError) {
        console.error("BROASTED D1 backup scheduler failed:", String(backupScheduleError?.message || backupScheduleError).slice(0, 180));
      }
    }
    // Keep an off-site Excel snapshot every 15 minutes once the owner has connected Drive.
    if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.HISTORY_DB) {
      try {
        const refreshToken = await env.PHONE_BOOK.get("google-drive:refresh-token");
        const lastAttempt = Number(await env.PHONE_BOOK.get("google-drive:last-sync-at") || 0);
        if (refreshToken && now - lastAttempt >= 15 * 60 * 1000) {
          await env.PHONE_BOOK.put("google-drive:last-sync-at", String(now), { expirationTtl: 86400 });
          const archiveResult = await googleDriveArchiveOrders(env);
          await env.PHONE_BOOK.put("google-drive:last-sync-success", JSON.stringify({
            at: new Date().toISOString(), orders: archiveResult.orders, rows: archiveResult.rows
          }), { expirationTtl: 60 * 60 * 24 * 30 });
        }
      } catch (error) {
        const message = String(error?.message || error).slice(0, 500);
        console.error("BROASTED scheduled Google Drive archive failed:", message.slice(0, 180));
        try { await env.PHONE_BOOK.put("google-drive:last-archive-error", JSON.stringify({at:new Date().toISOString(),stage:"scheduled-sync",message}), {expirationTtl: 7 * 86400}); } catch {}
      }
    }
    if (env.HISTORY_DB) {
      try { await env.HISTORY_DB.prepare("DELETE FROM order_idempotency WHERE order_saved=1 AND lease_until<?").bind(now).run(); }
      catch (error) { console.warn("BROASTED idempotency receipt cleanup deferred:", String(error?.message || error).slice(0, 120)); }
      try {
        const cleanupDay = new Date(now).toISOString().slice(0, 10);
        if (await env.PHONE_BOOK.get("orders:rate-limit-cleanup-date") !== cleanupDay) {
          await env.HISTORY_DB.prepare("CREATE TABLE IF NOT EXISTS order_creation_limits (telegram_id TEXT PRIMARY KEY NOT NULL, window_start INTEGER NOT NULL, order_count INTEGER NOT NULL DEFAULT 0)").run();
          await env.HISTORY_DB.prepare("DELETE FROM order_creation_limits WHERE window_start < ?")
            .bind(now - 24 * 60 * 60 * 1000).run();
          await env.PHONE_BOOK.put("orders:rate-limit-cleanup-date", cleanupDay, { expirationTtl: 3 * 86400 });
        }
      } catch (error) {
        console.warn("BROASTED order rate-limit cleanup deferred:", String(error?.message || error).slice(0, 120));
      }
    }
    await cleanupLegacyOrderStatusMarkers(env).catch(error => console.error("BROASTED legacy status-marker cleanup deferred:", String(error?.message || error).slice(0, 180)));
    await cleanupOldOrders(env, now).catch(() => {});
    await cleanupLegacyCustomerPhoneRecords(env).catch(() => {});
    await migrateCustomerPhoneRetention(env).catch(() => {});
    await migrateCustomerPersonalDataRetentionV2(env).catch(() => {});
    await cleanupExpiredCustomerPhones(env).catch(() => {});
    await cleanupExpiredTestOrders(env, now).catch(() => {});
    await migrateOrderPiiRetention(env).catch(() => {});
    // Actually run the 24-hour order PII redaction routine after its expiry migration.
    await cleanupExpiredOrderPii(env, now).catch(error => console.error("BROASTED order PII cleanup deferred:", String(error?.message || error).slice(0, 180)));
    await cleanupUnusedArchiveCopies(env);
    await monitorOrderHistory(env, now).catch(error => console.error('BROASTED history monitor failed', String(error?.message || error).slice(0, 200)));
    let orderIds = [];
    const fallbackOrderIds = new Set();
    if (env.HISTORY_DB) {
      try {
        orderIds = await listScheduledD1OrderIds(env);
      } catch (d1Error) {
        console.warn("BROASTED reminder index falling back from D1:", String(d1Error?.name || "D1Error"));
      }
      try {
        const fallbackIds = await listFallbackOrderIds(env);
        for (const id of fallbackIds) {
          fallbackOrderIds.add(id);
          if (!orderIds.includes(id)) orderIds.push(id);
        }
      } catch (kvError) {
        console.warn("BROASTED fallback reminder index unavailable:", String(kvError?.name || "KVError"));
      }
    } else {
      orderIds = await env.PHONE_BOOK.get("orders:index", "json");
    }
    if (!Array.isArray(orderIds) || !orderIds.length) return;
    for (const orderIdFromIndex of orderIds) {
      const currentOrderId = String(orderIdFromIndex);
      await runScheduledOrderSafely(currentOrderId, async () => {
        const entry = { name: "order:" + String(orderIdFromIndex) };
        let order = await getOrder(env, currentOrderId, fallbackOrderIds.has(currentOrderId));
        if (!order) return;
        if (order.status === "cancelled" && !order.stockReleased &&
            Array.isArray(order.stockReservations) && order.stockReservations.length) {
          order = await releaseCancelledOrderStock(env, order);
        }
        const customerOrderCreatedDelivered = await notifyCustomerOrderCreated(env, order);
        const customerNotificationsDelivered = !order.telegramId || await notifyCustomerStatus(env, order);
        const adminMessageDelivered = await updateTelegramOrderMessages(env, order);
        if ((!order.adminNotificationSentAt && !order.adminNotificationSuppressedAt) ||
            (Array.isArray(order.adminNotificationPendingChatIds) && order.adminNotificationPendingChatIds.length)) {
          const orderStatusLabels = {
            pending: "⏳ <b>ОЖИДАЕТ ПРИНЯТИЯ</b>", accepted: "✅ <b>ЗАКАЗ ПРИНЯТ</b>",
            preparing: "👨‍🍳 <b>ЗАКАЗ ГОТОВИТСЯ</b>", ready: "🎉 <b>ЗАКАЗ ГОТОВ</b>",
            courier: "🚴 <b>ПЕРЕДАН КУРЬЕРУ</b>",
            completed: order.mode === "delivery" ? "🏁 <b>ЗАКАЗ ДОСТАВЛЕН</b>" : "📦 <b>ЗАКАЗ ВЫДАН</b>",
            cancelled: "❌ <b>ЗАКАЗ ОТМЕНЁН</b>"
          };
          const recipients = Array.isArray(order.adminNotificationPendingChatIds) && order.adminNotificationPendingChatIds.length
            ? order.adminNotificationPendingChatIds
            : (Array.isArray(order.adminChatIds) && order.adminChatIds.length ? order.adminChatIds : await getAdminChatIds(env));
          const targets = Array.isArray(order.messageTargets) ? [...order.messageTargets] : [];
          const alreadyDelivered = new Set(targets.map(target => String(target.chatId)));
          const pendingIds = new Set(recipients.map(String));
          let ownerDelivered = alreadyDelivered.has(String(env.ADMIN_CHAT_ID));
          let ownerSuppressed = false;
          for (const chatId of recipients) {
            if (alreadyDelivered.has(String(chatId))) { pendingIds.delete(String(chatId)); continue; }
            let sentMessage;
            try {
              sentMessage = await telegramCall(env, "sendMessage", {
                chat_id: chatId,
                text: order.message + "\n\n" + (orderStatusLabels[order.status] || orderStatusLabels.pending),
                parse_mode: "HTML", disable_web_page_preview: true,
                reply_markup: orderKeyboard(order.orderId, order.orderUrl, order.status || "pending", order.mode)
              });
            } catch (error) {
              console.warn("BROASTED queued order notification retry failed:", String(error?.message || error).slice(0, 180));
              continue;
            }
            // Muted recipients are intentionally skipped by telegramCall (null result).
            // Remove them from retries and never dereference message_id on a null result.
            if (!sentMessage) {
              pendingIds.delete(String(chatId));
              if (String(chatId) === String(env.ADMIN_CHAT_ID)) ownerSuppressed = true;
              continue;
            }
            const target = { chatId: String(chatId), messageId: sentMessage.message_id };
            targets.push(target); alreadyDelivered.add(String(chatId)); pendingIds.delete(String(chatId));
            if (String(chatId) === String(env.ADMIN_CHAT_ID)) ownerDelivered = true;
            const updates = {
              messageTargets: [...targets], adminNotificationPendingChatIds: [...pendingIds],
              adminNotificationAttempts: Number(order.adminNotificationAttempts || 0) + 1
            };
            if (String(chatId) === String(env.ADMIN_CHAT_ID)) {
              updates.chatId = target.chatId; updates.messageId = target.messageId;
              updates.adminNotificationSentAt = new Date().toISOString(); updates.lastReminderAt = now;
            }
            order = await saveOrderNotificationState(env, order.orderId, updates,
              String(chatId) === String(env.ADMIN_CHAT_ID) ? ["lastAdminNotificationError"] : []);
          }
          const ownerTarget = targets.find(target => target.chatId === String(env.ADMIN_CHAT_ID));
          const finalUpdates = {
            messageTargets: targets,
            adminNotificationPendingChatIds: [...pendingIds],
            adminNotificationAttempts: Number(order.adminNotificationAttempts || 0) + 1
          };
          if (ownerDelivered && ownerTarget) {
            finalUpdates.chatId = ownerTarget.chatId;
            finalUpdates.messageId = ownerTarget.messageId;
            finalUpdates.adminNotificationSentAt = order.adminNotificationSentAt || new Date().toISOString();
            finalUpdates.lastReminderAt = order.lastReminderAt || now;
          } else if (ownerSuppressed) {
            // The owner explicitly muted admin notifications; treat this as a deliberate opt-out,
            // not a delivery failure that should be retried on every cron tick.
            finalUpdates.adminNotificationSuppressedAt = order.adminNotificationSuppressedAt || new Date().toISOString();
          } else {
            finalUpdates.lastAdminNotificationError = "Telegram пока не подтвердил доставку уведомления владельцу";
          }
          order = await saveOrderNotificationState(env, order.orderId, finalUpdates,
            ownerDelivered || ownerSuppressed ? ["lastAdminNotificationError"] : []);
          if (!ownerDelivered && !ownerSuppressed) return;
        }
        if (["completed", "cancelled"].includes(order.status)) {
          let archived = false;
          if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.HISTORY_DB) {
            try {
              const refreshToken = await env.PHONE_BOOK.get("google-drive:refresh-token");
              if (refreshToken) {
                const archiveResult = await googleDriveArchiveOrders(env, [order]);
                archived = archiveResult.confirmedOrderIds.includes(String(order.orderId));
                if (archived) await env.PHONE_BOOK.put("google-drive:last-order-archive", JSON.stringify({at:new Date().toISOString(),orderId:String(order.orderId),orders:archiveResult.orders,rows:archiveResult.rows}), {expirationTtl: 7 * 86400});
                else await env.PHONE_BOOK.put("google-drive:last-archive-error", JSON.stringify({at:new Date().toISOString(),stage:"scheduled-order",orderId:String(order.orderId),message:"Архив вернул ответ без подтверждения orderId"}), {expirationTtl: 7 * 86400});
              }
            } catch (error) {
              const message = String(error?.message || error).slice(0, 500);
              console.error("BROASTED scheduled final archive deferred:", message.slice(0, 180));
              try { await env.PHONE_BOOK.put("google-drive:last-archive-error", JSON.stringify({at:new Date().toISOString(),stage:"scheduled-order",orderId:String(order.orderId),message}), {expirationTtl: 7 * 86400}); } catch {}
            }
          }
          if (archived && adminMessageDelivered && customerNotificationsDelivered && customerOrderCreatedDelivered) {
            try { await deleteFinishedOrder(env, order); } catch (error) { console.error("BROASTED scheduled final cleanup deferred:", String(error?.message || error).slice(0, 180)); }
          }
          return;
        }
        if (order.status !== "pending" || now - Number(order.lastReminderAt || 0) < 30000) return;
        const orderId = order.orderId || entry.name.slice("order:".length);
        if (!env.HISTORY_DB && await env.PHONE_BOOK.get("accepted:" + orderId)) return;
        const reminder = `🔔 <b>ЗАКАЗ ВСЁ ЕЩЁ НЕ ПРИНЯТ</b>
Заказ: <b>${escapeHtml(orderId)}</b>
Сумма: <b>${Number(order.total || 0).toLocaleString("ru-RU")} ₽</b>
Нажмите «Принять заказ», чтобы остановить напоминания.`;
        const recipients = Array.isArray(order.adminChatIds) && order.adminChatIds.length ? order.adminChatIds : [order.chatId].filter(Boolean);
        let delivered = false;
        let deliveryError = "";
        for (const chatId of recipients) {
          try {
            if (!env.HISTORY_DB && await env.PHONE_BOOK.get("accepted:" + orderId)) break;
            const current = await getOrder(env, orderId, fallbackOrderIds.has(String(orderId)));
            if (!current || current.status !== "pending") break;
            await telegramCall(env, "sendMessage", {
              chat_id: chatId,
              text: reminder,
              parse_mode: "HTML",
              disable_web_page_preview: true,
              reply_markup: orderKeyboard(orderId, order.orderUrl, order.status || "pending", order.mode)
            });
            delivered = true;
          } catch (error) {
            deliveryError = String(error?.message || "Telegram reminder delivery failed").slice(0, 250);
            console.error("BROASTED reminder delivery failed", orderId, deliveryError);
          }
        }
        // Persist both successful sends and failures so a silent Telegram/API error is diagnosable.
        const current = await getOrder(env, orderId, fallbackOrderIds.has(String(orderId)));
        if (current && current.status === "pending" && (env.HISTORY_DB || !(await env.PHONE_BOOK.get("accepted:" + orderId)))) {
          current.lastReminderAttemptAt = now;
          if (delivered) {
            current.lastReminderAt = now;
            current.reminderCount = Number(current.reminderCount || 0) + 1;
            delete current.lastReminderError;
            delete current.lastReminderErrorAt;
          } else {
            current.lastReminderError = deliveryError || "No reminder recipient could be reached";
            current.lastReminderErrorAt = new Date(now).toISOString();
          }
          await saveOrder(env, current);
        }
      });
    }
  }
};