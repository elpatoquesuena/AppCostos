import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import {
  getFirestore, collection, doc, getDoc, getDocs, onSnapshot, setDoc, serverTimestamp, writeBatch
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";
import { initWebEditor } from "./editor.js";

const $ = (id) => document.getElementById(id);
const TABLES = ["ingredients", "ingredient_prices", "recipes", "recipe_items", "recipe_prices", "settings"];
const LABELS = {
  ingredients: "Insumos",
  ingredient_prices: "Historial de precios de insumos",
  recipes: "Recetas",
  recipe_items: "Ingredientes de recetas",
  recipe_prices: "Historial de precios de recetas",
  settings: "Parámetros"
};
let app, auth, db, currentSnapshot = null, currentRecords = [];
let unsubscribeRecords = null;
let initError = "";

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
function dateText(value) {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : new Intl.DateTimeFormat("es-AR").format(d);
}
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
    if (!workbook.SheetNames.includes(table)) throw new Error("El archivo está incompleto: falta la hoja " + table + ".");
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[table],{defval:"",raw:true});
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
  const ingredients=unique("ingredients","id"), recipes=unique("recipes","id");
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
  $("count-ingredients").textContent = formatNumber(displayTables?.ingredients?.length ?? 0);
  $("count-recipes").textContent = formatNumber(displayTables?.recipes?.length ?? 0);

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
function renderIngredients() {
  const rows = tablesForDisplay()?.ingredients;
  const filter = $("ingredient-filter").value.trim().toLocaleLowerCase("es-AR");
  if (!Array.isArray(rows)) {
    $("ingredients-body").innerHTML = emptyRow(4, "No hay datos de insumos en la copia manual.");
    return;
  }
  const filtered = rows.filter(r => String(r.name ?? "").toLocaleLowerCase("es-AR").includes(filter));
  $("ingredients-body").innerHTML = filtered.length ? filtered.map(r => `
    <tr><td><strong>${escapeHtml(r.name || "Sin nombre")}</strong>${r.description ? `<div class="muted">${escapeHtml(r.description)}</div>` : ""}</td>
    <td>${escapeHtml(formatNumber(r.qty))} ${escapeHtml(r.unit || "")}</td>
    <td>${escapeHtml(formatMoney(r.price))}</td><td>${escapeHtml(dateText(r.updated))}</td><td><button class="small secondary" data-edit="ingredient" data-sync-id="${escapeHtml(r.sync_id || "")}">Editar</button></td></tr>`).join("") : emptyRow(5, "No hay insumos que coincidan con la búsqueda.");
}
function renderRecipes() {
  const rows = tablesForDisplay()?.recipes;
  const filter = $("recipe-filter").value.trim().toLocaleLowerCase("es-AR");
  if (!Array.isArray(rows)) {
    $("recipes-body").innerHTML = emptyRow(4, "No hay datos de recetas en la copia manual.");
    return;
  }
  const filtered = rows.filter(r => String(r.name ?? "").toLocaleLowerCase("es-AR").includes(filter));
  $("recipes-body").innerHTML = filtered.length ? filtered.map(r => `
    <tr><td><strong>${escapeHtml(r.name || "Sin nombre")}</strong>${r.description ? `<div class="muted">${escapeHtml(r.description)}</div>` : ""}</td>
    <td>${escapeHtml(formatNumber(r.yield_qty))} ${escapeHtml(r.yield_unit || "")}</td>
    <td>${escapeHtml(formatMoney(r.sale_price))}</td><td>${escapeHtml(dateText(r.updated))}</td><td><button class="small secondary" data-edit="recipe" data-sync-id="${escapeHtml(r.sync_id || "")}">Editar</button></td></tr>`).join("") : emptyRow(5, "No hay recetas que coincidan con la búsqueda.");
}

function budgetUnit(raw) {
  const u=String(raw??"").trim().toLowerCase().replace(/\\s/g,"");
  if(["kg","kilo","kilos","kilogramo","kilogramos"].includes(u)) return {dimension:"mass",factor:1000};
  if(["g","gr","gramo","gramos"].includes(u)) return {dimension:"mass",factor:1};
  if(["l","lt","lts","litro","litros"].includes(u)) return {dimension:"volume",factor:1000};
  if(["ml","cc","mililitro","mililitros"].includes(u)) return {dimension:"volume",factor:1};
  if(["unidad","unidades","u","unid"].includes(u)) return {dimension:"count",factor:1};
  return {dimension:"other:"+u,factor:1};
}
function renderBudget() {
  const select=$("budget-recipe"), input=$("budget-portions"), result=$("budget-result");
  if(!select||!input||!result) return;
  const tables=tablesForDisplay()||{};
  const recipes=Array.isArray(tables.recipes)?tables.recipes:[];
  const previous=select.value;
  select.innerHTML='<option value="">Seleccioná una receta…</option>'+recipes
    .slice().sort((a,b)=>String(a.name??"").localeCompare(String(b.name??""),"es"))
    .map(r=>'<option value="'+escapeHtml(r.sync_id??("snapshot:"+r.id))+'">'+escapeHtml(r.name||"Sin nombre")+'</option>').join("");
  if([...select.options].some(o=>o.value===previous)) select.value=previous;
  const recipe=recipes.find(r=>(r.sync_id??("snapshot:"+r.id))===select.value);
  if(!recipe) { result.className="budget-result muted"; result.textContent="Seleccioná una receta para consultar sus costos."; return; }
  const getRelated=(table, recipeRow)=>{
    const rows=Array.isArray(tables[table])?tables[table]:[];
    return rows.filter(row=>row.recipe_sync_id!=null
      ? String(row.recipe_sync_id)===String(recipeRow.sync_id)
      : String(row.recipe_id)===String(recipeRow.id));
  };
  const ingredients=Array.isArray(tables.ingredients)?tables.ingredients:[];
  const recipeItems=getRelated("recipe_items",recipe);
  if(!recipeItems.length) { result.className="budget-result warning"; result.textContent="Esta receta no tiene ingredientes asociados. Agregalos desde la app para poder calcular el presupuesto."; return; }
  let batchCost=0, problem="";
  for(const item of recipeItems) {
    const ingredient=ingredients.find(x=>item.ingredient_sync_id!=null
      ? String(x.sync_id)===String(item.ingredient_sync_id)
      : String(x.id)===String(item.ingredient_id));
    if(!ingredient) { problem="Hay un ingrediente asociado que no está disponible."; break; }
    const used=budgetUnit(item.unit), pack=budgetUnit(ingredient.unit);
    const packQty=Number(ingredient.qty), usedQty=Number(item.qty), price=Number(ingredient.price);
    if(used.dimension!==pack.dimension) { problem="Las unidades de "+(ingredient.name||"un ingrediente")+" son incompatibles."; break; }
    if(!(packQty>0)||!Number.isFinite(usedQty)||!Number.isFinite(price)) { problem="Revisá la cantidad y el precio de "+(ingredient.name||"un ingrediente")+"."; break; }
    batchCost+=(price/(packQty*pack.factor))*(usedQty*used.factor);
  }
  const settings=Array.isArray(tables.settings)?tables.settings:[];
  const setting=(key,fallback)=>{const row=settings.find(x=>String(x.key)===key);return row?Number(row.value):fallback;};
  const hourlyRate=setting("hourly_rate",0), margin=setting("ideal_margin",60);
  const minutes=Number(recipe.minutes)||0;
  batchCost+=(minutes/60)*hourlyRate;
  const yieldQty=Number(recipe.yield_qty), saleQty=Number(recipe.sale_qty);
  const yieldUnit=budgetUnit(recipe.yield_unit), saleUnit=budgetUnit(recipe.sale_unit);
  if(!problem&&(yieldUnit.dimension!==saleUnit.dimension||!(yieldQty>0)||!(saleQty>0))) problem="El rendimiento y la presentación de venta usan unidades incompatibles o cantidades inválidas.";
  if(problem) { result.className="budget-result warning"; result.textContent=problem; return; }
  const presentationCost=batchCost*(saleQty*saleUnit.factor)/(yieldQty*yieldUnit.factor);
  const currentPortions=Number(recipe.portions_per_presentation)||1;
  const portions=Number(input.value);
  const money=value=>formatMoney(value);
  let html='<div class="budget-summary"><div><span>Costo de la receta completa</span><strong>'+money(batchCost)+'</strong></div><div><span>Costo por presentación ('+formatNumber(currentPortions)+' porciones)</span><strong>'+money(presentationCost)+'</strong></div><div><span>Precio de venta actual</span><strong>'+money(recipe.sale_price)+'</strong></div><div><span>Margen ideal configurado</span><strong>'+formatNumber(margin)+'%</strong></div></div>';
  if(input.value.trim()!=="") {
    if(!(portions>0)) html+='<p class="warning-text">Ingresá una cantidad de porciones mayor que cero.</p>';
    else {
      const cost=presentationCost*portions/currentPortions;
      const canSuggest=margin>=0&&margin<100;
      const suggested=canSuggest?cost/(1-margin/100):NaN;
      html+='<div class="budget-total"><span>Presupuesto para '+formatNumber(portions)+' porciones</span><strong>'+money(cost)+'</strong><div class="suggested-price"><span>Precio de venta sugerido</span><strong>'+(canSuggest?money(suggested):"No disponible")+'</strong></div>'+(canSuggest?"":'<p class="warning-text">El margen ideal debe ser igual o mayor que 0% y menor que 100%. Revisalo en Parámetros.</p>')+'</div>';
    }
  }
  result.className="budget-result";
  result.innerHTML=html;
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
    renderRecipes();
    renderBudget();

    // Keep the web view synchronized while Android publishes record changes.
    if (unsubscribeRecords) unsubscribeRecords();
    unsubscribeRecords = onSnapshot(recordsRef, (snapshot) => {
      currentRecords = snapshot.docs.map(d => ({ id: d.id, data: d.data() }));
      renderAudit();
      renderIngredients();
      renderRecipes();
    renderBudget();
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
$("refresh-button").addEventListener("click", loadData);
$("export-backup-button").addEventListener("click",exportBackupFile);
$("import-backup-button").addEventListener("click",()=>$("import-backup-file").click());
$("import-backup-file").addEventListener("change",event=>{const file=event.target.files?.[0];if(file)importBackupFile(file);});
$("backup-button").addEventListener("click", () => {
  if (window.confirm("Se reemplazará la copia manual actual por una fotografía completa de los registros individuales vigentes. Los registros de sincronización no se modificarán. ¿Querés continuar?")) updateManualSnapshot();
});
$("ingredient-filter").addEventListener("input", renderIngredients);
$("recipe-filter").addEventListener("input", renderRecipes);
$("budget-recipe").addEventListener("change", renderBudget);
$("budget-portions").addEventListener("input", renderBudget);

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
