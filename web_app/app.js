import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import {
  getFirestore, collection, doc, getDoc, getDocs, onSnapshot, setDoc, serverTimestamp, writeBatch, runTransaction
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";
import { initWebEditor } from "./editor.js";

const $ = (id) => document.getElementById(id);
const TABLES = ["ingredients", "packaging", "ingredient_prices", "recipes", "recipe_items", "recipe_prices", "settings"];
const LABELS = {
  ingredients: "Insumos",
  packaging: "Descartables y packaging",
  ingredient_prices: "Historial de precios de insumos",
  recipes: "Recetas",
  recipe_items: "Ingredientes de recetas",
  recipe_prices: "Historial de precios de recetas",
  settings: "Parámetros"
};
let app, auth, db, currentSnapshot = null, currentRecords = [];
let unsubscribeRecords = null;
let initError = "";

function activateTab(name){
  document.querySelectorAll(".nav-tab").forEach(x=>{const active=x.dataset.tab===name;x.classList.toggle("active",active);if(active)x.setAttribute("aria-current","page");else x.removeAttribute("aria-current");});
  $("settings-button").classList.toggle("active",name==="settings");
  document.querySelectorAll(".tab-page").forEach(x=>x.classList.toggle("active",x.id==="tab-"+name));
}
function setStatus(message, kind = "") {
  const el = $("status-message");
  el.textContent = message;
  el.className = "notice" + (kind ? " " + kind : "");
}
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}
function formatNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? new Intl.NumberFormat("es-AR", { maximumFractionDigits: 3 }).format(n) : "—";
}
function formatMoney(value) {
  const n = Number(value);
  return Number.isFinite(n) ? new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS", maximumFractionDigits: 2 }).format(n) : "—";
}
function formatSuggestedMoney(value,decimals) {
  const digits=Math.max(0,Math.min(12,Number(decimals)||0));
  const n=Number(value);
  return Number.isFinite(n)?new Intl.NumberFormat("es-AR",{style:"currency",currency:"ARS",minimumFractionDigits:digits,maximumFractionDigits:digits}).format(n):"—";
}
function dateText(value) {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : new Intl.DateTimeFormat("es-AR").format(d);
}
function ageInDays(value) { if(!value)return null;const d=new Date(value);return Number.isNaN(d.getTime())?null:Math.max(0,Math.floor((Date.now()-d.getTime())/86400000)); }
function updatedWithAge(value,threshold) { const days=ageInDays(value);if(days===null)return '<span class="age-warning">⚠ Sin fecha de actualización</span>';const old=days>threshold;return escapeHtml(dateText(value))+' <span class="age-days '+(old?"age-warning":"")+'">· '+(old?"⚠ ":"")+'hace '+days+(days===1?" día":" días")+'</span>'; }
function staleItemThreshold() { const n=Number((currentTables().settings||[]).find(x=>x.key==="stale_item_days")?.value??30);return Number.isInteger(n)&&n>=1?n:30; }
function dateTimeText(value) {
  if (!value) return "—";
  const raw = typeof value.toDate === "function" ? value.toDate() : value;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? "—" : new Intl.DateTimeFormat("es-AR",{dateStyle:"short",timeStyle:"short"}).format(d);
}
function emptyRow(cols, message) {
  return `<tr><td class="empty" colspan="${cols}">${escapeHtml(message)}</td></tr>`;
}
function tablesFromSnapshot() {
  return currentSnapshot && currentSnapshot.tables && typeof currentSnapshot.tables === "object"
    ? currentSnapshot.tables : null;
}

// Prefer the synchronized live records for any table that has been published by Android.
// Keep the manual snapshot only as a fallback for tables not yet present in records.
function tablesForDisplay() {
  const snapshotTables = tablesFromSnapshot() || {};
  const result = {};
  for (const table of TABLES) {
    const liveRows = new Map();
    let hasLiveRecords = false;
    for (const item of currentRecords) {
      const data = item.data || {};
      if (data.table !== table) continue;
      hasLiveRecords = true;
      const syncId = String(data.syncId || item.id);
      if (data.deleted === true) liveRows.delete(syncId);
      else liveRows.set(syncId, { ...(data.payload ?? {}), sync_id: syncId, _version: Number(data.version || 0) });
    }

    // Use one authoritative source per table. Merging snapshot rows with live records
    // can show the same ingredient or recipe twice when their IDs use different formats.
    if (hasLiveRecords) {
      result[table] = [...liveRows.values()];
      continue;
    }

    const snapshotRows = Array.isArray(snapshotTables[table]) ? snapshotTables[table] : [];
    const uniqueRows = new Map();
    for (const row of snapshotRows) {
      const key = row.sync_id ? String(row.sync_id) : (row.id != null ? `snapshot:${row.id}` : null);
      if (key) uniqueRows.set(key, row);
    }
    result[table] = [...uniqueRows.values()];
  }
  return result;
}
function buildSnapshotTables() {
  const live = new Map(TABLES.map(table => [table, new Map()]));
  for (const item of currentRecords) {
    const data = item.data || {};
    const table = data.table;
    const syncId = String(data.syncId || item.id || "");
    if (!live.has(table) || !syncId) continue;
    if (data.deleted === true) live.get(table).delete(syncId);
    else live.get(table).set(syncId, data.payload || {});
  }
  const rows = Object.fromEntries(TABLES.map(table => [table, []]));
  const ingredientIds = new Map();
  const recipeIds = new Map();

  const sorted = table => [...live.get(table).entries()].sort((a,b) => a[0].localeCompare(b[0]));
  sorted("ingredients").forEach(([syncId,p],index) => {
    const id = index + 1;
    ingredientIds.set(syncId,id);
    rows.ingredients.push({id,name:p.name ?? "",description:p.description ?? "",qty:p.qty ?? 0,unit:p.unit ?? "",price:p.price ?? 0,updated:p.updated ?? ""});
  });
  sorted("packaging").forEach(([syncId,p],index) => rows.packaging.push({id:index+1,name:p.name ?? "",description:p.description ?? "",presentation_qty:p.presentation_qty ?? 1,price:p.price ?? 0,updated:p.updated ?? ""}));
  sorted("recipes").forEach(([syncId,p],index) => {
    const id = index + 1;
    recipeIds.set(syncId,id);
    rows.recipes.push({id,name:p.name ?? "",description:p.description ?? "",minutes:p.minutes ?? 0,yield_qty:p.yield_qty ?? 0,yield_unit:p.yield_unit ?? "",sale_qty:p.sale_qty ?? 0,sale_unit:p.sale_unit ?? "",portions_per_presentation:p.portions_per_presentation ?? 1,sale_price:p.sale_price ?? 0,updated:p.updated ?? "",sale_updated:p.sale_updated ?? ""});
  });
  sorted("ingredient_prices").forEach(([syncId,p],index) => {
    const parent = ingredientIds.get(String(p.ingredient_sync_id || ""));
    if (!parent) throw new Error("No se puede crear el respaldo: hay un historial de precios de insumo sin su insumo asociado.");
    rows.ingredient_prices.push({id:index+1,ingredient_id:parent,price:p.price ?? 0,date:p.date ?? ""});
  });
  sorted("recipe_prices").forEach(([syncId,p],index) => {
    const parent = recipeIds.get(String(p.recipe_sync_id || ""));
    if (!parent) throw new Error("No se puede crear el respaldo: hay un historial de precios de receta sin su receta asociada.");
    rows.recipe_prices.push({id:index+1,recipe_id:parent,price:p.price ?? 0,date:p.date ?? ""});
  });
  sorted("recipe_items").forEach(([syncId,p],index) => {
    const recipe = recipeIds.get(String(p.recipe_sync_id || ""));
    const ingredient = ingredientIds.get(String(p.ingredient_sync_id || ""));
    if (!recipe || !ingredient) throw new Error("No se puede crear el respaldo: hay un ingrediente de receta con referencias incompletas.");
    rows.recipe_items.push({id:index+1,recipe_id:recipe,ingredient_id:ingredient,qty:p.qty ?? 0,unit:p.unit ?? ""});
  });
  sorted("settings").forEach(([key,p]) => rows.settings.push({key,value:p.value ?? ""}));
  return rows;
}

async function updateManualSnapshot() {
  if (!auth.currentUser) return;
  const button = $("backup-button");
  button.disabled = true;
  button.textContent = "Generando copia…";
  try {
    if (!currentRecords.length) throw new Error("No hay registros individuales para respaldar. No se modificó la copia manual.");
    const tables = buildSnapshotTables();
    const uid = auth.currentUser.uid;
    const ref = doc(db,"users",uid,"appData","current");
    await setDoc(ref,{formatVersion:1,updatedAt:serverTimestamp(),tables});
    const saved = await getDoc(ref);
    currentSnapshot = saved.exists() ? saved.data() : null;
    renderAudit();
    renderIngredients();
    renderPackaging();
    renderRecipes();
    renderBudget();
    setStatus("Copia manual actualizada correctamente a partir de los registros individuales vigentes. La sincronización automática no se modificó.","success");
  } catch (error) {
    console.error(error);
    setStatus(error?.message || "No se pudo actualizar la copia manual. No se modificaron los registros individuales.","warning");
  } finally {
    button.disabled = false;
    button.textContent = "Actualizar copia de respaldo";
  }
}


const TABLE_FIELDS = {
  ingredients:["id","name","description","qty","unit","price","updated"],
  packaging:["id","name","description","presentation_qty","price","updated"],
  ingredient_prices:["id","ingredient_id","price","date"],
  recipes:["id","name","description","minutes","yield_qty","yield_unit","sale_qty","sale_unit","portions_per_presentation","sale_price","updated","sale_updated"],
  recipe_items:["id","recipe_id","ingredient_id","qty","unit"],
  recipe_prices:["id","recipe_id","price","date"],
  settings:["key","value"]
};
function requireXlsx() {
  if (!window.XLSX) throw new Error("No se pudo cargar el módulo de archivos Excel. Revisá la conexión e intentá nuevamente.");
  return window.XLSX;
}
function exportBackupFile() {
  try {
    if (!currentRecords.length) throw new Error("No hay registros individuales para exportar.");
    const XLSX = requireXlsx();
    const tables = buildSnapshotTables();
    const workbook = XLSX.utils.book_new();
    for (const table of TABLES) {
      const rows = tables[table].map(row => Object.fromEntries(TABLE_FIELDS[table].map(field => [field,row[field] ?? ""])));
      const sheet = XLSX.utils.aoa_to_sheet([TABLE_FIELDS[table],...rows.map(row => TABLE_FIELDS[table].map(field => row[field] ?? ""))]);
      XLSX.utils.book_append_sheet(workbook,sheet,table);
    }
    XLSX.writeFile(workbook,"AppCostos-backup-" + new Date().toISOString().slice(0,10) + ".xlsx",{compression:true});
    setStatus("Respaldo Excel descargado correctamente. Incluye una hoja por cada tabla.","success");
  } catch(error) { console.error(error); setStatus(error?.message || "No se pudo generar el respaldo.","warning"); }
}
function validateBackupWorkbook(workbook) {
  const XLSX = requireXlsx();
  const tables = {};
  for (const table of TABLES) {
    if (!workbook.SheetNames.includes(table) && table !== "packaging") throw new Error("El archivo está incompleto: falta la hoja " + table + ".");
    const rows = workbook.SheetNames.includes(table) ? XLSX.utils.sheet_to_json(workbook.Sheets[table],{defval:"",raw:true}) : [];
    tables[table] = rows.map(row => {
      const clean = {};
      for (const field of TABLE_FIELDS[table]) clean[field] = row[field] ?? "";
      return clean;
    });
  }
  const unique=(table,field)=>{
    const seen=new Set();
    for(const row of tables[table]) {
      const value=String(row[field]??"");
      if(!value||seen.has(value)) throw new Error("Hay identificadores vacíos o repetidos en " + LABELS[table] + ".");
      seen.add(value);
    }
    return seen;
  };
  const ingredients=unique("ingredients","id"), packaging=unique("packaging","id"), recipes=unique("recipes","id");
  unique("ingredient_prices","id"); unique("recipe_prices","id"); unique("recipe_items","id"); unique("settings","key");
  for(const row of tables.ingredient_prices) if(!ingredients.has(String(row.ingredient_id))) throw new Error("Hay un historial de precios sin su insumo asociado.");
  for(const row of tables.recipe_prices) if(!recipes.has(String(row.recipe_id))) throw new Error("Hay un historial de precios sin su receta asociada.");
  for(const row of tables.recipe_items) if(!ingredients.has(String(row.ingredient_id))||!recipes.has(String(row.recipe_id))) throw new Error("Hay ingredientes de recetas con referencias incompletas.");
  return tables;
}

function recordsFromBackup(tables) {
  const ids={ingredients:new Map(),recipes:new Map()}, records=[];
  for(const table of ["ingredients","recipes"]) for(const row of tables[table]) ids[table].set(String(row.id),crypto.randomUUID().replaceAll("-",""));
  const add=(table,syncId,payload)=>records.push({table,syncId,payload});
  for(const r of tables.ingredients) add("ingredients",ids.ingredients.get(String(r.id)),{name:String(r.name??""),description:String(r.description??""),qty:Number(r.qty??0),unit:String(r.unit??""),price:Number(r.price??0),updated:String(r.updated??"")});
  for(const r of tables.packaging) add("packaging",crypto.randomUUID().replaceAll("-",""),{name:String(r.name??""),description:String(r.description??""),presentation_qty:Number(r.presentation_qty||1),price:Number(r.price??0),unit:"unidad",updated:String(r.updated??"")});
  for(const r of tables.recipes) add("recipes",ids.recipes.get(String(r.id)),{name:String(r.name??""),description:String(r.description??""),minutes:Number(r.minutes??0),yield_qty:Number(r.yield_qty??0),yield_unit:String(r.yield_unit??""),sale_qty:Number(r.sale_qty??0),sale_unit:String(r.sale_unit??""),portions_per_presentation:Number(r.portions_per_presentation??1),sale_price:Number(r.sale_price??0),updated:String(r.updated??""),sale_updated:String(r.sale_updated??"")});
  for(const r of tables.ingredient_prices) add("ingredient_prices",crypto.randomUUID().replaceAll("-",""),{ingredient_sync_id:ids.ingredients.get(String(r.ingredient_id)),price:Number(r.price??0),date:String(r.date??"")});
  for(const r of tables.recipe_prices) add("recipe_prices",crypto.randomUUID().replaceAll("-",""),{recipe_sync_id:ids.recipes.get(String(r.recipe_id)),price:Number(r.price??0),date:String(r.date??"")});
  for(const r of tables.recipe_items) add("recipe_items",crypto.randomUUID().replaceAll("-",""),{recipe_sync_id:ids.recipes.get(String(r.recipe_id)),ingredient_sync_id:ids.ingredients.get(String(r.ingredient_id)),qty:Number(r.qty??0),unit:String(r.unit??"")});
  for(const r of tables.settings) add("settings",String(r.key),{key:String(r.key),value:String(r.value??"")});
  for(const r of records) for(const value of Object.values(r.payload)) if(typeof value==="number"&&!Number.isFinite(value)) throw new Error("El respaldo contiene valores numéricos inválidos.");
  return records;
}

async function importBackupFile(file) {
  if(!auth.currentUser||!file) return;
  const button=$("import-backup-button"); button.disabled=true; button.textContent="Importando…";
  try {
    if (!/\.xlsx$/i.test(file.name)) throw new Error("Seleccioná un archivo Excel .xlsx de respaldo de AppCostos.");
    const XLSX = requireXlsx();
    const workbook = XLSX.read(await file.arrayBuffer(),{type:"array",cellDates:false});
    const tables=validateBackupWorkbook(workbook);
    const imported=recordsFromBackup(tables);
    const confirmed=window.confirm("Esta operación reemplazará los datos sincronizados de tu cuenta por el contenido del archivo. Los registros actuales se marcarán como eliminados y se publicarán los del respaldo. Antes de continuar, asegurate de que ningún teléfono tenga cambios pendientes de sincronizar. ¿Querés importar este respaldo?");
    if(!confirmed) return;
    const uid=auth.currentUser.uid, old=currentRecords.slice(), oldById=new Map(old.map(x=>[x.id,x.data||{}])), writes=[];
    const importedIds=new Set(imported.map(item=>item.table+"__"+item.syncId));
    for(const item of old) {
      if(importedIds.has(item.id)) continue;
      const d=item.data||{}, parts=item.id.split("__");
      writes.push({ref:doc(db,"users",uid,"records",item.id),data:{table:d.table||parts[0],syncId:String(d.syncId||parts.slice(1).join("__")),version:Number(d.version||0)+1,deleted:true,payload:d.payload||{},updatedAt:new Date()}});
    }
    for(const item of imported) {
      const id=item.table+"__"+item.syncId, previous=oldById.get(id);
      writes.push({ref:doc(db,"users",uid,"records",id),data:{table:item.table,syncId:item.syncId,version:Number(previous?.version||0)+1,deleted:false,payload:item.payload,updatedAt:new Date()}});
    }
    if(writes.length>450) throw new Error("Este respaldo requiere más de 450 operaciones de Firestore. Para evitar una importación parcial, no se modificó ningún dato. Dividí el respaldo o reducí el historial antes de volver a intentarlo.");
    if(writes.length) {
      const batch=writeBatch(db);
      for(const w of writes) batch.set(w.ref,w.data);
      await batch.commit();
    }
    await setDoc(doc(db,"users",uid,"appData","current"),{formatVersion:1,updatedAt:serverTimestamp(),tables});
    await loadData();
    setStatus("Respaldo importado correctamente. Los datos nuevos ya están publicados para sincronizarse con Android.","success");
  } catch(error) { console.error(error); setStatus(error?.message||"No se pudo importar el respaldo.","warning"); }
  finally { button.disabled=false; button.textContent="Importar respaldo"; $("import-backup-file").value=""; }
}

function renderAudit() {
  const snapshotTables = tablesFromSnapshot();
  const active = new Map(TABLES.map(t => [t, new Map()]));
  for (const item of currentRecords) {
    const data = item.data;
    const table = data.table;
    const syncId = data.syncId || item.id;
    if (!active.has(table) || !syncId) continue;
    const map = active.get(table);
    if (data.deleted === true) map.delete(syncId);
    else map.set(syncId, data.payload ?? {});
  }
  let html = '<table><thead><tr><th>Tabla</th><th>Copia manual</th><th>Registros activos</th><th>Estado</th></tr></thead><tbody>';
  for (const table of TABLES) {
    const snapCount = Array.isArray(snapshotTables?.[table]) ? snapshotTables[table].length : null;
    const recordsCount = active.get(table).size;
    let state = "Sin copia manual";
    if (snapCount !== null) {
      state = snapCount === recordsCount ? "Misma cantidad" : "Copia manual desactualizada";
      if (snapCount === 0 && recordsCount === 0) state = "Vacío en ambas";
    }
    const stateClass = state === "Misma cantidad" || state === "Vacío en ambas" ? "muted" : (state === "Copia manual desactualizada" ? "info-state" : "");
    html += `<tr><td>${escapeHtml(LABELS[table])}</td><td>${snapCount === null ? "—" : snapCount}</td><td>${recordsCount}</td><td class="${stateClass}">${escapeHtml(state)}</td></tr>`;
  }
  html += "</tbody></table>";
  $("audit-table-wrap").innerHTML = html;
  $("backup-updated-label").textContent = "Última copia manual: " + dateTimeText(currentSnapshot?.updatedAt);
  const recordsCount = currentRecords.filter(x => x.data.deleted !== true).length;
  $("count-records").textContent = formatNumber(recordsCount);
  const displayTables = tablesForDisplay();
  window.__appCostosRows = displayTables;

  if (!currentSnapshot) {
    setStatus("No se encontró la copia manual users/{uid}/appData/current. No se modificó ningún dato. Antes de seguir, verificá la sincronización manual desde Android.", "warning");
  } else {
    const mismatches = TABLES.filter(t => {
      const expected = Array.isArray(snapshotTables?.[t]) ? snapshotTables[t].length : null;
      return expected !== null && expected !== active.get(t).size;
    });
    if (mismatches.length) {
      setStatus("La copia manual es una referencia histórica y no se actualiza con cada cambio. En las tablas que tienen registros individuales, esos documentos son la fuente vigente que utiliza la web y Android. Las diferencias de cantidad con la copia manual son informativas y no indican por sí solas pérdida de datos.", "info");
    } else {
      setStatus("La copia manual y los registros individuales tienen la misma cantidad por tabla. Los cambios web se guardan como registros versionados compatibles con la sincronización de Android.", "");
    }
  }
}
function currentTables() { return tablesForDisplay() || {}; }
function relatedRows(table, field, value) {
  return (currentTables()[table] || []).filter(row => String(row[field] ?? "") === String(value ?? ""));
}
function recipeIngredientRows(recipe) {
  const items = currentTables().recipe_items || [];
  return items.filter(item => item.recipe_sync_id != null
    ? String(item.recipe_sync_id) === String(recipe.sync_id)
    : String(item.recipe_id) === String(recipe.id));
}
function findIngredient(item) {
  return (currentTables().ingredients || []).find(row => item.ingredient_sync_id != null
    ? String(row.sync_id) === String(item.ingredient_sync_id)
    : String(row.id) === String(item.ingredient_id));
}
function ingredientUnitInfo(raw) {
  const u=String(raw??"").trim().toLowerCase().replace(/\\s/g,"");
  if(["kg","kilo","kilos","kilogramo","kilogramos"].includes(u)) return {dimension:"mass",factor:1000};
  if(["g","gr","gramo","gramos"].includes(u)) return {dimension:"mass",factor:1};
  if(["l","lt","lts","litro","litros"].includes(u)) return {dimension:"volume",factor:1000};
  if(["ml","cc","mililitro","mililitros"].includes(u)) return {dimension:"volume",factor:1};
  if(["unidad","unidades","u","unid"].includes(u)) return {dimension:"count",factor:1};
  return {dimension:"other:"+u,factor:1};
}
function recipeCost(recipe) {
  const tables=currentTables(), items=recipeIngredientRows(recipe);
  let ingredientCost=0;
  for(const item of items) {
    const ingredient=findIngredient(item);
    if(!ingredient) return {error:"Hay un insumo asociado que no está disponible."};
    const used=ingredientUnitInfo(item.unit), pack=ingredientUnitInfo(ingredient.unit);
    if(used.dimension!==pack.dimension) return {error:"Las unidades de "+ingredient.name+" son incompatibles."};
    const packQty=Number(ingredient.qty), usedQty=Number(item.qty), price=Number(ingredient.price);
    if(!(packQty>0)||!(usedQty>=0)||!(price>=0)) return {error:"Revisá la presentación, cantidad o precio de "+ingredient.name+"."};
    ingredientCost += (price/(packQty*pack.factor))*(usedQty*used.factor);
  }
  const settings=tables.settings||[];
  const rateRow=settings.find(x=>x.key==="hourly_rate");
  const laborCost=(Number(recipe.minutes)||0)/60*(rateRow?Number(rateRow.value):0);
  return {cost:ingredientCost+laborCost,ingredientCost,laborCost,items};
}
function renderIngredients() {
  const rows = currentTables().ingredients || [];
  const filter = $("ingredient-filter").value.trim().toLocaleLowerCase("es-AR");
  const filtered = rows.filter(r => String(r.name ?? "").toLocaleLowerCase("es-AR").includes(filter));
  $("ingredients-body").innerHTML = filtered.length ? filtered.slice().sort((a,b)=>String(a.name||"").localeCompare(String(b.name||""),"es")).map(r => `
    <tr><td><button class="text-action" data-detail="ingredient" data-sync-id="${escapeHtml(r.sync_id || "")}"><strong>${escapeHtml(r.name || "Sin nombre")}</strong></button>${r.description ? `<div class="muted">${escapeHtml(r.description)}</div>` : ""}</td>
    <td>${escapeHtml(formatNumber(r.qty))} ${escapeHtml(r.unit || "")}</td>
    <td><strong>${escapeHtml(formatMoney(r.price))}</strong></td><td>${updatedWithAge(r.updated,staleItemThreshold())}</td>
    <td class="row-actions"><button class="small secondary" data-edit="ingredient" data-sync-id="${escapeHtml(r.sync_id || "")}">Editar</button><button class="small secondary" data-delete="ingredient" data-sync-id="${escapeHtml(r.sync_id || "")}">Eliminar</button></td></tr>`).join("") : emptyRow(5, rows.length ? "No hay insumos que coincidan con la búsqueda." : "Todavía no hay insumos registrados.");
}
function packagingUnitPrice(row) { const qty=Number(row?.presentation_qty)||1; return Number(row?.price||0)/qty; }
function renderPackaging() {
  const rows=currentTables().packaging||[];
  const filter=$("packaging-filter").value.trim().toLocaleLowerCase("es-AR");
  const filtered=rows.filter(r=>String(r.name??"").toLocaleLowerCase("es-AR").includes(filter));
  $("packaging-body").innerHTML=filtered.length?filtered.slice().sort((x,y)=>String(x.name||"").localeCompare(String(y.name||""),"es")).map(r=>'<tr><td><strong>'+escapeHtml(r.name||"Sin nombre")+'</strong>'+(r.description?'<div class="muted">'+escapeHtml(r.description)+'</div>':"")+'</td><td>'+formatNumber(Number(r.presentation_qty)||1)+' unidades</td><td><strong>'+formatMoney(r.price)+'</strong></td><td>'+formatMoney(packagingUnitPrice(r))+'</td><td>'+updatedWithAge(r.updated,staleItemThreshold())+'</td><td class="row-actions"><button class="small secondary" data-edit="packaging" data-sync-id="'+escapeHtml(r.sync_id||"")+'">Editar</button><button class="small secondary" data-delete="packaging" data-sync-id="'+escapeHtml(r.sync_id||"")+'">Eliminar</button></td></tr>').join(""):emptyRow(6,rows.length?"No hay descartables que coincidan con la búsqueda.":"Todavía no hay descartables registrados.");
}
function renderRecipes() {
  const rows = currentTables().recipes || [];
  const filter = $("recipe-filter").value.trim().toLocaleLowerCase("es-AR");
  const filtered = rows.filter(r => String(r.name ?? "").toLocaleLowerCase("es-AR").includes(filter));
  $("recipes-body").innerHTML = filtered.length ? filtered.slice().sort((a,b)=>String(a.name||"").localeCompare(String(b.name||""),"es")).map(r => {
    const result=recipeCost(r);
    const info=ingredientUnitInfo(r.yield_unit), sale=ingredientUnitInfo(r.sale_unit);
    const compatible=info.dimension===sale.dimension&&Number(r.yield_qty)>0;
    const presentation=compatible&&!result.error?result.cost*(Number(r.sale_qty)*sale.factor)/(Number(r.yield_qty)*info.factor):NaN;
    return `<tr><td><button class="text-action" data-detail="recipe" data-sync-id="${escapeHtml(r.sync_id || "")}"><strong>${escapeHtml(r.name || "Sin nombre")}</strong></button>${r.description ? `<div class="muted">${escapeHtml(r.description)}</div>` : ""}</td>
      <td>${escapeHtml(formatNumber(r.yield_qty))} ${escapeHtml(r.yield_unit || "")}</td>
      <td>${result.error?"No disponible":Number.isFinite(presentation)?escapeHtml(formatMoney(presentation)):"Unidades incompatibles"}${result.items?.length===0?'<div class="warning-text">Sin ingredientes asociados</div>':""}</td>
      <td>${escapeHtml(formatMoney(r.sale_price))}</td><td class="row-actions"><button class="small secondary" data-edit="recipe" data-sync-id="${escapeHtml(r.sync_id || "")}">Editar</button><button class="small secondary" data-delete="recipe" data-sync-id="${escapeHtml(r.sync_id || "")}">Eliminar</button></td></tr>`;
  }).join("") : emptyRow(5, rows.length ? "No hay recetas que coincidan con la búsqueda." : "Todavía no hay recetas registradas.");
}
function budgetUnit(raw) {
  const u=String(raw??"").trim().toLowerCase().replace(/\s/g,"");
  if(["kg","kilo","kilos","kilogramo","kilogramos"].includes(u)) return {dimension:"mass",factor:1000};
  if(["g","gr","gramo","gramos"].includes(u)) return {dimension:"mass",factor:1};
  if(["l","lt","lts","litro","litros"].includes(u)) return {dimension:"volume",factor:1000};
  if(["ml","cc","mililitro","mililitros"].includes(u)) return {dimension:"volume",factor:1};
  if(["unidad","unidades","u","unid"].includes(u)) return {dimension:"count",factor:1};
  return {dimension:"other:"+u,factor:1};
}
let selectedBudgetRecipeId = "";
let budgetPackagingSelections = [];
let selectedBudgetPackagingId = "";
function renderBudgetPackaging() {
  const rows=currentTables().packaging||[];
  const search=$("budget-packaging-search"), matches=$("budget-packaging-matches"), host=$("budget-packaging-list");
  if(!search||!matches||!host)return 0;
  const q=search.value.trim().toLocaleLowerCase("es-AR");
  const filtered=q?rows.filter(r=>String(r.name||"").toLocaleLowerCase("es-AR").includes(q))
    .sort((x,y)=>String(x.name||"").localeCompare(String(y.name||""),"es")):[];
  matches.innerHTML=filtered.length?filtered.map(r=>'<button type="button" class="budget-match '+(selectedBudgetPackagingId===String(r.sync_id||"")?'selected':'')+'" data-budget-packaging-select="'+escapeHtml(r.sync_id||"")+'">'+escapeHtml(r.name||"Sin nombre")+' — '+formatMoney(packagingUnitPrice(r))+'/u · presentación de '+formatNumber(Number(r.presentation_qty)||1)+' u</button>').join(""):'<p class="muted">'+(q?'No se encontraron descartables.':'Escribí para buscar un descartable.')+'</p>';
  host.innerHTML=budgetPackagingSelections.map((item,index)=>{const row=rows.find(r=>String(r.sync_id)===item.syncId);if(!row)return "";return '<div class="budget-packaging-row"><span><strong>'+escapeHtml(row.name)+'</strong><small>'+formatMoney(packagingUnitPrice(row))+' por unidad</small></span><label>Cantidad<input type="number" min="1" step="1" value="'+escapeHtml(item.qty)+'" data-packaging-qty="'+index+'"></label><strong>'+formatMoney(Number(item.qty)*packagingUnitPrice(row))+'</strong><button type="button" class="small secondary" data-packaging-remove="'+index+'">Quitar</button></div>';}).join("")||'<p class="muted">Todavía no agregaste descartables a este presupuesto.</p>';
  return budgetPackagingSelections.reduce((sum,item)=>{const row=rows.find(r=>String(r.sync_id)===item.syncId);return sum+(row?packagingUnitPrice(row)*Number(item.qty):0);},0);
}
function roundSuggestedPrice(value,decimals,mode) {
  if(!Number.isFinite(value)) return NaN;
  const factor=Math.pow(10,decimals);
  if(!Number.isFinite(factor)||factor===0) return NaN;
  const scaled=value*factor;
  if(!Number.isFinite(scaled)) return NaN;
  const rounded=mode==="up"?Math.ceil(scaled):mode==="down"?Math.floor(scaled):Math.round(scaled);
  return rounded/factor;
}
function renderBudget() {
  const search=$("budget-search"), matches=$("budget-matches"), result=$("budget-result");
  if(!search||!matches||!result) return;
  const tables=currentTables(), recipes=tables.recipes||[], ingredients=tables.ingredients||[], packagingRows=tables.packaging||[], settings=tables.settings||[];
  const packagingCost=renderBudgetPackaging();
  const q=search.value.trim().toLocaleLowerCase("es-AR");
  const filtered=recipes.filter(r=>String(r.name||"").toLocaleLowerCase("es-AR").includes(q))
    .sort((a,b)=>String(a.name||"").localeCompare(String(b.name||""),"es"));
  matches.innerHTML=filtered.length?filtered.map(r=>'<button type="button" class="budget-match '+(String(r.sync_id||r.id)===selectedBudgetRecipeId?'selected':'')+'" data-budget-select="'+escapeHtml(r.sync_id||("snapshot:"+r.id))+'">'+escapeHtml(r.name||"Sin nombre")+'</button>').join(""):'<p class="muted">'+(q?'No se encontraron recetas con ese nombre.':'Escribí para buscar una receta.')+'</p>';
  const recipe=recipes.find(r=>String(r.sync_id||("snapshot:"+r.id))===selectedBudgetRecipeId);
  if(!recipe){result.className="budget-result muted";result.textContent="Buscá y seleccioná una receta para consultar sus costos.";return;}
  const calc=recipeCost(recipe);
  if(calc.error){result.className="budget-result warning";result.textContent=calc.error;return;}
  if(!calc.items.length){result.className="budget-result warning";result.textContent="Esta receta no tiene ingredientes asociados. Agregalos desde Recetas para calcular el presupuesto.";return;}
  const value=key=>settings.find(x=>x.key===key)?.value;
  const margin=Number(value("ideal_margin")??60);
  const roundingDecimals=Number(value("price_rounding_decimals")??0);
  const roundingMode=String(value("price_rounding_mode")??"symmetric");
  const yi=ingredientUnitInfo(recipe.yield_unit), si=ingredientUnitInfo(recipe.sale_unit);
  if(yi.dimension!==si.dimension||!(Number(recipe.yield_qty)>0)||!(Number(recipe.sale_qty)>0)){result.className="budget-result warning";result.textContent="El rendimiento y la presentación de venta usan unidades incompatibles o cantidades inválidas.";return;}
  const basePortions=Number(recipe.portions_per_presentation)||1;
  $("budget-portions").placeholder="Ej. "+formatNumber(basePortions);
  const presentationFactor=(Number(recipe.sale_qty)*si.factor)/(Number(recipe.yield_qty)*yi.factor);
  const presentationIngredientCost=calc.ingredientCost*presentationFactor;
  const portionsInput=$("budget-portions").value.trim();
  const portions=portionsInput===""?basePortions:Number(portionsInput);
  const recipeIngredientIds=new Set(calc.items.map(item=>{const row=findIngredient(item);return row?String(row.sync_id||""): "";}));
  const updateDates=[];
  for(const id of recipeIngredientIds){const row=ingredients.find(x=>String(x.sync_id||"")===id);if(row?.updated){const d=new Date(row.updated);if(!Number.isNaN(d.getTime()))updateDates.push(d);}}
  for(const item of budgetPackagingSelections){const row=packagingRows.find(x=>String(x.sync_id||"")===item.syncId);if(row?.updated){const d=new Date(row.updated);if(!Number.isNaN(d.getTime()))updateDates.push(d);}}
  const oldestUpdate=updateDates.length?new Date(Math.min(...updateDates.map(d=>d.getTime()))):null;
  const validRounding=margin>=0&&margin<100&&Number.isSafeInteger(roundingDecimals)&&Math.abs(roundingDecimals)<=12&&["up","down","symmetric"].includes(roundingMode);
  const baseTotalCost=presentationIngredientCost+calc.laborCost;
  const baseSuggested=validRounding?roundSuggestedPrice(baseTotalCost/(1-margin/100),roundingDecimals,roundingMode):NaN;
  const salePriceBelowSuggested=validRounding&&Number(recipe.sale_price)<baseSuggested;
  let html='<div class="budget-summary"><div><span>Precio de venta ('+formatNumber(basePortions)+' porciones)</span><strong class="'+(salePriceBelowSuggested?'budget-sale-price-low':'')+'">'+formatMoney(recipe.sale_price)+'</strong></div><div><span>Margen ideal configurado</span><strong>'+formatNumber(margin)+'%</strong></div><div><span>Insumos de la receta base ('+formatNumber(basePortions)+' porciones)</span><strong>'+formatMoney(presentationIngredientCost)+'</strong></div><div><span>Actualizado</span><strong>'+dateText(oldestUpdate?oldestUpdate.toISOString():null)+'</strong></div></div>';
  if(!(portions>0)||!Number.isFinite(portions)) html+='<p class="warning-text">Ingresá una cantidad de porciones mayor que cero.</p>';
  else {
    const scaledIngredientCost=presentationIngredientCost*portions/basePortions;
    const totalCost=scaledIngredientCost+calc.laborCost+packagingCost;
    const valid=validRounding;
    const unrounded=valid?totalCost/(1-margin/100):NaN;
    const suggested=valid?roundSuggestedPrice(unrounded,roundingDecimals,roundingMode):NaN;
    html+='<div class="budget-total"><span class="budget-breakdown-title">Presupuesto de '+escapeHtml(recipe.name)+' para '+formatNumber(portions)+' porciones</span><div class="budget-breakdown"><div><span>Costo de los insumos</span><strong>'+formatMoney(scaledIngredientCost)+'</strong></div><div><span>Costo de mano de obra</span><strong>'+formatMoney(calc.laborCost)+'</strong></div><div><span>Costo de descartables y packaging</span><strong>'+formatMoney(packagingCost)+'</strong></div></div><div class="budget-grand-total"><span>Costo total</span><strong>'+formatMoney(totalCost)+'</strong></div><div class="suggested-price"><span>Precio de venta sugerido</span><strong>'+(valid?formatSuggestedMoney(suggested,roundingDecimals):"No disponible")+'</strong></div>'+(valid?"":'<p class="warning-text">Revisá el margen ideal y la configuración del redondeo en Parámetros.</p>')+'</div>';
  }
  result.className="budget-result";result.innerHTML='<h3>'+escapeHtml(recipe.name)+'</h3>'+html;
}
function renderHomeAndParameters() {
  const tables=currentTables();
  const settings=tables.settings||[];
  const value=key=>settings.find(x=>x.key===key)?.value;
  const rate=Number(value("hourly_rate")??0), margin=Number(value("ideal_margin")??60);
  if(document.activeElement!==$("hourly-rate")) $("hourly-rate").value=String(rate);
  if(document.activeElement!==$("ideal-margin")) $("ideal-margin").value=String(margin);
  const decimals=Number(value("price_rounding_decimals")??0), mode=String(value("price_rounding_mode")??"symmetric");
  if(document.activeElement!==$("price-rounding-decimals")) $("price-rounding-decimals").value=String(decimals);
  if(document.activeElement!==$("price-rounding-mode")) $("price-rounding-mode").value=mode;
  const staleDays=Number(value("stale_item_days")??30);
  if(document.activeElement!==$("stale-item-days")) $("stale-item-days").value=String(Number.isInteger(staleDays)&&staleDays>=1?staleDays:30);
  const updated=value("hourly_rate_updated");
  $("hourly-updated").textContent=updated?"Última actualización del valor hora: "+dateText(updated):"Todavía no se registró una actualización del valor hora.";
  $("sync-summary").textContent="Conectado a Firestore. La web recibe cambios en tiempo real mientras la sesión esté abierta.";
}
async function saveParameters(event) {
  event.preventDefault();
  const rate=Number($("hourly-rate").value), margin=Number($("ideal-margin").value), decimals=Number($("price-rounding-decimals").value), mode=$("price-rounding-mode").value, staleDays=Number($("stale-item-days").value);
  if(!Number.isFinite(rate)||rate<0||!Number.isFinite(margin)||margin<0||margin>=100||!Number.isSafeInteger(decimals)||Math.abs(decimals)>12||!["up","down","symmetric"].includes(mode)||!Number.isSafeInteger(staleDays)||staleDays<1||staleDays>3650){setStatus("Revisá los parámetros: valor hora, margen, redondeo y días de alerta deben tener valores válidos. El umbral admite entre 1 y 3650 días.","warning");return;}
  const uid=auth.currentUser.uid, now=new Date().toISOString();
  const entries=[["hourly_rate",String(rate)],["ideal_margin",String(margin)],["price_rounding_decimals",String(decimals)],["price_rounding_mode",mode],["stale_item_days",String(staleDays)]];
  const previous=(currentTables().settings||[]).find(x=>x.key==="hourly_rate");
  if(!previous||Number(previous.value)!==rate) entries.push(["hourly_rate_updated",now]);
  try{
    await runTransaction(db,async tx=>{
      const refs=entries.map(([key])=>doc(db,"users",uid,"records","settings__"+key));
      const snaps=[];for(const ref of refs)snaps.push(await tx.get(ref));
      entries.forEach(([key,value],i)=>{const snap=snaps[i],version=snap.exists()?Number(snap.data().version||0):0;tx.set(refs[i],{table:"settings",syncId:key,version:version+1,deleted:false,payload:{key,value},updatedAt:new Date()});});
    });
    setStatus("Parámetros guardados. Los cambios ya están disponibles para la sincronización con Android.","success");
    await loadData();
  }catch(error){console.error(error);setStatus(error?.message||"No se pudieron guardar los parámetros.","warning");}
}
async function showDetail(kind,syncId) {
  const table=kind==="ingredient"?"ingredients":kind==="packaging"?"packaging":"recipes";
  const row=(currentTables()[table]||[]).find(x=>String(x.sync_id||"")===String(syncId));
  if(!row)return;
  $("detail-title").textContent=row.name||"Detalle";
  const host=$("detail-content");
  if(kind==="ingredient"){
    const history=(currentTables().ingredient_prices||[]).filter(x=>String(x.ingredient_sync_id||"")===String(row.sync_id||"")).sort((a,b)=>String(b.date||"").localeCompare(String(a.date||"")));
    const used=(currentTables().recipe_items||[]).filter(x=>String(x.ingredient_sync_id||"")===String(row.sync_id||""));
    const recipes=used.map(item=>(currentTables().recipes||[]).find(r=>String(r.sync_id||"")===String(item.recipe_sync_id||""))).filter(Boolean);
    const base=ingredientUnitInfo(row.unit), baseLabel=base.dimension==="mass"?"kg":base.dimension==="volume"?"l":"unidad";
    const unitPrice=Number(row.qty)>0?Number(row.price)*(base.factor===1?1000:1)/Number(row.qty):0;
    host.innerHTML='<p>'+escapeHtml(row.description||"Sin descripción")+'</p><p><strong>Presentación:</strong> '+formatNumber(row.qty)+' '+escapeHtml(row.unit)+'</p><p><strong>Precio de la presentación:</strong> '+formatMoney(row.price)+'</p><p><strong>Precio por '+baseLabel+':</strong> '+formatMoney(unitPrice)+'</p><p><strong>Última actualización:</strong> '+dateText(row.updated)+'</p><h4>Recetas que lo usan</h4>'+(recipes.length?'<ul>'+recipes.map(r=>'<li>'+escapeHtml(r.name)+'</li>').join("")+'</ul>':'<p class="muted">Ninguna por ahora.</p>')+'<h4>Historial de precios</h4>'+(history.length?'<ul class="history-list">'+history.map(x=>'<li><strong>'+formatMoney(x.price)+' / '+baseLabel+'</strong><span>'+dateText(x.date)+'</span></li>').join("")+'</ul>':'<p class="muted">Sin historial registrado.</p>');
  }else{
    const calc=recipeCost(row), items=calc.items||[];
    const yi=ingredientUnitInfo(row.yield_unit),si=ingredientUnitInfo(row.sale_unit),compatible=yi.dimension===si.dimension&&Number(row.yield_qty)>0;
    const saleCost=compatible&&!calc.error?calc.cost*(Number(row.sale_qty)*si.factor)/(Number(row.yield_qty)*yi.factor):NaN;
    const margin=Number(row.sale_price)>0&&Number.isFinite(saleCost)?(Number(row.sale_price)-saleCost)/Number(row.sale_price)*100:0;
    const history=(currentTables().recipe_prices||[]).filter(x=>String(x.recipe_sync_id||"")===String(row.sync_id||"")).sort((a,b)=>String(b.date||"").localeCompare(String(a.date||"")));
    host.innerHTML='<p>'+escapeHtml(row.description||"Sin descripción")+'</p><p><strong>Tiempo de preparación:</strong> '+formatNumber(row.minutes)+' min</p><p><strong>Rendimiento:</strong> '+formatNumber(row.yield_qty)+' '+escapeHtml(row.yield_unit)+'</p><p><strong>Costo estimado de la receta:</strong> '+(calc.error?escapeHtml(calc.error):formatMoney(calc.cost))+'</p><p><strong>Presentación de venta:</strong> '+formatNumber(row.sale_qty)+' '+escapeHtml(row.sale_unit)+'</p><p><strong>Costo estimado por presentación:</strong> '+(Number.isFinite(saleCost)?formatMoney(saleCost):"No disponible")+'</p><p><strong>Precio de venta:</strong> '+formatMoney(row.sale_price)+'</p><p><strong>Margen de contribución:</strong> '+formatNumber(margin)+'%</p><h4>Ingredientes</h4>'+(items.length?'<div class="table-wrap"><table><thead><tr><th>Insumo</th><th>Cantidad</th><th>Costo usado</th></tr></thead><tbody>'+items.map(item=>{const ing=findIngredient(item);if(!ing)return "";const u=ingredientUnitInfo(item.unit),p=ingredientUnitInfo(ing.unit),cost=u.dimension===p.dimension?Number(ing.price)/(Number(ing.qty)*p.factor)*Number(item.qty)*u.factor:NaN;return '<tr><td>'+escapeHtml(ing.name)+'</td><td>'+formatNumber(item.qty)+' '+escapeHtml(item.unit)+'</td><td>'+formatMoney(cost)+'</td></tr>';}).join("")+'</tbody></table></div>':'<p class="warning-text">Agregá ingredientes para calcular el costo.</p>')+'<h4>Historial de precios de venta</h4>'+(history.length?'<ul class="history-list">'+history.map(x=>'<li><strong>'+formatMoney(x.price)+'</strong><span>'+dateText(x.date)+'</span></li>').join("")+'</ul>':'<p class="muted">Sin historial registrado.</p>');
  }
  $("detail-dialog").showModal();
}
async function deleteRecord(kind,syncId) {
  const table=kind==="ingredient"?"ingredients":kind==="packaging"?"packaging":"recipes";
  const row=(currentTables()[table]||[]).find(x=>String(x.sync_id||"")===String(syncId));
  if(!row)return;
  const related=(currentRecords||[]).filter(x=>x.data?.deleted!==true&&x.data?.table==="recipe_items"&&
    (kind==="ingredient"?String(x.data.payload?.ingredient_sync_id)===String(syncId):String(x.data.payload?.recipe_sync_id)===String(syncId)));
  if(kind==="ingredient"&&related.length){setStatus("No se puede eliminar: el insumo está asociado a una receta.","warning");return;}
  const label=kind==="ingredient"?"el insumo":kind==="packaging"?"el descartable o packaging":"la receta";
  if(!window.confirm("¿Eliminar "+label+" «"+row.name+"»?"+(kind==="recipe"?" También se quitarán sus ingredientes asociados y el historial de precios.":kind==="ingredient"?" Se eliminará también su historial de precios.":"")))return;
  const uid=auth.currentUser.uid, refs=[];
  refs.push({table,syncId,recordId:table+"__"+syncId});
  const otherTables=kind==="ingredient"?["ingredient_prices"]:kind==="packaging"?[]:["recipe_items","recipe_prices"];
  for(const item of currentRecords){
    const d=item.data||{},t=d.table,s=String(d.syncId||item.id.split("__").slice(1).join("__"));
    if(d.deleted===true||!otherTables.includes(t))continue;
    const payload=d.payload||{};
    const match=kind==="ingredient"?String(payload.ingredient_sync_id)===String(syncId):String(payload.recipe_sync_id)===String(syncId);
    if(match)refs.push({table:t,syncId:s,recordId:item.id});
  }
  await runTransaction(db,async tx=>{
    const docs=refs.map(x=>doc(db,"users",uid,"records",x.recordId)),snaps=[];
    for(const ref of docs)snaps.push(await tx.get(ref));
    refs.forEach((item,i)=>{const snap=snaps[i];if(!snap.exists())return;const d=snap.data();tx.set(docs[i],{table:item.table,syncId:item.syncId,version:Number(d.version||0)+1,deleted:true,payload:d.payload||{},updatedAt:new Date()});});
  });
  setStatus(kind==="ingredient"?"Insumo eliminado.":kind==="packaging"?"Descartable eliminado.":"Receta eliminada.","success");
}
async function loadData() {
  if (!auth.currentUser) return;
  setStatus("Consultando la copia manual y los registros individuales…");
  $("global-error").textContent = "";
  const uid = auth.currentUser.uid;
  try {
    const copyRef = doc(db, "users", uid, "appData", "current");
    const copySnap = await getDoc(copyRef);
    currentSnapshot = copySnap.exists() ? copySnap.data() : null;
    const recordsRef = collection(db, "users", uid, "records");
    const recordsSnap = await getDocs(recordsRef);
    currentRecords = recordsSnap.docs.map(d => ({ id: d.id, data: d.data() }));
    renderAudit();
    renderIngredients();
    renderPackaging();
    renderRecipes();
    renderBudget();
    renderHomeAndParameters();

    // Keep the web view synchronized while Android publishes record changes.
    if (unsubscribeRecords) unsubscribeRecords();
    unsubscribeRecords = onSnapshot(recordsRef, (snapshot) => {
      currentRecords = snapshot.docs.map(d => ({ id: d.id, data: d.data() }));
      renderAudit();
      renderIngredients();
      renderPackaging();
      renderRecipes();
      renderBudget();
      renderHomeAndParameters();
    }, (error) => {
      console.error(error);
      setStatus("No se pudo mantener la actualización en tiempo real. Podés usar el botón Actualizar para volver a consultar.", "warning");
    });
  } catch (error) {
    console.error(error);
    setStatus("No se pudieron leer los datos. Revisá la conexión, el proyecto Firebase y las reglas de Firestore.", "error-notice");
    $("global-error").textContent = error?.message || "Error al consultar Firebase.";
  }
}
$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("login-error").textContent = "";
  if (initError) {
    $("login-error").textContent = initError;
    return;
  }
  try {
    await signInWithEmailAndPassword(auth, $("email").value.trim(), $("password").value);
  } catch (error) {
    $("login-error").textContent = error?.message || "No se pudo iniciar sesión.";
  }
});
$("logout-button").addEventListener("click", () => signOut(auth));
$("settings-button").addEventListener("click",()=>activateTab("settings"));
$("refresh-button").addEventListener("click", loadData);
$("export-backup-button").addEventListener("click",exportBackupFile);
$("import-backup-button").addEventListener("click",()=>$("import-backup-file").click());
$("import-backup-file").addEventListener("change",event=>{const file=event.target.files?.[0];if(file)importBackupFile(file);});
$("backup-button").addEventListener("click", () => {
  if (window.confirm("Se reemplazará la copia manual actual por una fotografía completa de los registros individuales vigentes. Los registros de sincronización no se modificarán. ¿Querés continuar?")) updateManualSnapshot();
});
$("ingredient-filter").addEventListener("input", renderIngredients);
$("packaging-filter").addEventListener("input",renderPackaging);
$("budget-packaging-add").addEventListener("click",()=>{const id=selectedBudgetPackagingId;if(!id){setStatus("Buscá y seleccioná un descartable antes de agregarlo.","warning");return;}const qty=Number($("budget-packaging-qty").value||1);if(!Number.isInteger(qty)||qty<1){setStatus("La cantidad de descartables debe ser un número entero mayor que cero.","warning");return;}const existing=budgetPackagingSelections.find(x=>x.syncId===id);if(existing)existing.qty=Number(existing.qty)+qty;else budgetPackagingSelections.push({syncId:id,qty});selectedBudgetPackagingId="";$("budget-packaging-search").value="";$("budget-packaging-qty").value="1";renderBudget();});
$("budget-packaging-search").addEventListener("input",()=>{selectedBudgetPackagingId="";renderBudget();});
$("budget-packaging-list").addEventListener("change",event=>{const index=event.target.dataset.packagingQty;if(index===undefined)return;const qty=Number(event.target.value);if(Number.isInteger(qty)&&qty>=1){budgetPackagingSelections[Number(index)].qty=qty;renderBudget();}else{setStatus("La cantidad de descartables debe ser un número entero mayor que cero.","warning");}});
$("budget-packaging-list").addEventListener("click",event=>{const index=event.target.dataset.packagingRemove;if(index===undefined)return;budgetPackagingSelections.splice(Number(index),1);renderBudget();});
$("recipe-filter").addEventListener("input", renderRecipes);
$("budget-search").addEventListener("input", renderBudget);
$("budget-portions").addEventListener("input", renderBudget);
$("parameters-form").addEventListener("submit",saveParameters);
$("detail-close").addEventListener("click",()=>$("detail-dialog").close());
document.addEventListener("click",event=>{
  const tab=event.target.closest("[data-tab]");
  if(tab) activateTab(tab.dataset.tab);
  const go=event.target.closest("[data-go]");
  if(go) activateTab(go.dataset.go);
  const detail=event.target.closest("[data-detail]");
  if(detail) showDetail(detail.dataset.detail,detail.dataset.syncId);
  const del=event.target.closest("[data-delete]");
  if(del) deleteRecord(del.dataset.delete,del.dataset.syncId).then(loadData).catch(error=>{console.error(error);setStatus(error?.message||"No se pudo eliminar el registro.","warning");});
  const budget=event.target.closest("[data-budget-select]");
  if(budget){selectedBudgetRecipeId=budget.dataset.budgetSelect;renderBudget();}
  const packaging=event.target.closest("[data-budget-packaging-select]");
  if(packaging){selectedBudgetPackagingId=packaging.dataset.budgetPackagingSelect;const row=(currentTables().packaging||[]).find(x=>String(x.sync_id||"")===selectedBudgetPackagingId);$("budget-packaging-search").value=row?.name||"";renderBudget();}
});

if (firebaseConfig.apiKey.startsWith("REEMPLAZAR") || firebaseConfig.appId.startsWith("REEMPLAZAR")) {
  initError = "Falta configurar la aplicación web en web_app/firebase-config.js. Registrá una app Web en Firebase Console y pegá su configuración.";
  $("login-error").textContent = initError;
} else {
  try {
    app = initializeApp(firebaseConfig);
    auth = getAuth(app);
    db = getFirestore(app);
    onAuthStateChanged(auth, async user => {
      $("login-panel").hidden = !!user;
      $("app-panel").hidden = !user;
      if (user) {
        initWebEditor(auth, db);
        $("account-label").textContent = "Sesión iniciada: " + user.email;
        await loadData();
      } else {
        if (unsubscribeRecords) {
          unsubscribeRecords();
          unsubscribeRecords = null;
        }
        currentSnapshot = null;
        currentRecords = [];
      }
    });
  } catch (error) {
    initError = error?.message || "No se pudo iniciar Firebase.";
    $("login-error").textContent = initError;
  }
}
