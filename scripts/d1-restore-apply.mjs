#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
const PRODUCTION_D1_ID="95778d98-ff3a-446b-826d-77e9c27428d5";
function parseArgs(argv){const out={};for(let i=0;i<argv.length;i++){const k=argv[i];if(!["--sql","--confirm-target"].includes(k)||!argv[i+1]||argv[i+1].startsWith("--"))throw new Error("Использование: node scripts/d1-restore-apply.mjs --sql ./broasted-restore.sql --confirm-target BROASTED_RESTORE_DRILL");out[k.slice(2)]=argv[++i];}if(!out.sql||!out["confirm-target"])throw new Error("Обязательны --sql и --confirm-target.");return out;}
export function validateRestoreConfig(toml,confirmTarget){
 const name=/^\s*database_name\s*=\s*"([^"]+)"/m.exec(toml)?.[1],id=/^\s*database_id\s*=\s*"([^"]+)"/m.exec(toml)?.[1],target=/^\s*RESTORE_TARGET_NAME\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
 if(confirmTarget!=="BROASTED_RESTORE_DRILL"||name!==confirmTarget||target!==confirmTarget)throw new Error("Конфигурация должна указывать только на BROASTED_RESTORE_DRILL.");
 if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id||"")||id.toLowerCase()===PRODUCTION_D1_ID)throw new Error("ID D1 отсутствует, невалиден или совпадает с production. Укажите ID новой временной базы.");
 return {databaseName:name,databaseId:id};
}
async function main(){
 const o=parseArgs(process.argv.slice(2)),config=await readFile(new URL("./d1-restore-worker/wrangler.toml",import.meta.url),"utf8");validateRestoreConfig(config,o["confirm-target"]);
 const base=String(process.env.RESTORE_WORKER_URL||"").replace(/\/$/,""),token=String(process.env.RESTORE_TOKEN||"");if(!/^https:\/\//i.test(base)||token.length<32)throw new Error("Задайте RESTORE_WORKER_URL (HTTPS) и RESTORE_TOKEN (не менее 32 символов) в окружении.");
 const h={Authorization:"Bearer "+token},hr=await fetch(base+"/health",{headers:h}),health=await hr.json().catch(()=>({}));if(!hr.ok||!health.ok)throw new Error("Не удалось проверить целевой Worker: "+(health.error||hr.status));
 if(health.target!==o["confirm-target"])throw new Error("Имя целевой базы ("+health.target+") не совпадает с подтверждением ("+o["confirm-target"]+"). Остановка.");if(!health.empty)throw new Error("Целевая база не пуста. Никаких изменений не сделано.");
 const sql=await readFile(o.sql,"utf8"),r=await fetch(base+"/restore",{method:"POST",headers:{...h,"content-type":"text/plain; charset=utf-8"},body:sql}),data=await r.json().catch(()=>({}));if(!r.ok||!data.ok)throw new Error(JSON.stringify(data,null,2));process.stdout.write(JSON.stringify(data,null,2)+"\n");
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(e=>{process.stderr.write("D1 restore apply failed: "+String(e?.message||e)+"\n");process.exitCode=1;});
