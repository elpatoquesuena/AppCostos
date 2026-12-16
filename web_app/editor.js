import { doc, runTransaction } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";

let auth = null;
let db = null;
let saving = false;
const $ = id => document.getElementById(id);
const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const uuid = () => crypto.randomUUID().replaceAll("-", "");
const number = value => {
  const s = String(value ?? "").trim().replace(/\s/g, "");
  if (s.includes(",") && s.includes(".")) return Number(s.lastIndexOf(",") > s.lastIndexOf(".") ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, ""));
  return Number(s.replace(",", "."));
};
const basePrice = (price, qty, unit) => qty > 0 ? price * (["g","gr","gramo","gramos","ml","cc","mililitro","mililitros"].includes(String(unit).toLowerCase()) ? 1000 : 1) / qty : 0;
function recipeItemsFor(row) {
  const rows = window.__appCostosRows?.recipe_items || [];
  return rows.filter(item => item.recipe_sync_id != null
    ? String(item.recipe_sync_id) === String(row?.sync_id)
    : String(item.recipe_id) === String(row?.id));
}
function renderRecipeItems(row) {
  const host=$("recipe-items-editor");if(!host)return;
  const ingredients=window.__appCostosRows?.ingredients||[],related=row?recipeItemsFor(row):[];
  host.innerHTML='<div class="recipe-items-heading"><strong>Insumos de la receta</strong><button type="button" class="small secondary" id="add-recipe-item">Agregar insumo</button></div><div id="recipe-items-list">'+related.map(recipeItemMarkup).join("")+'</div>'+(ingredients.length?'<p class="muted">Buscá cada insumo e indicá la cantidad y unidad. El costo y su porcentaje se actualizan automáticamente.</p>':'<p class="muted">Primero tenés que crear al menos un insumo.</p>');
  host.hidden=false;updateRecipeCostPreview();
}
function recipeItemMarkup(item) {
  const ingredients=window.__appCostosRows?.ingredients||[],selected=item.ingredient_sync_id!=null?String(item.ingredient_sync_id):item.ingredient_id!=null?"snapshot:"+item.ingredient_id:"";
  const ingredient=ingredients.find(x=>(x.sync_id||("snapshot:"+x.id))===selected);
  return '<div class="recipe-item-row" data-sync-id="'+esc(item.sync_id||"")+'"><label class="recipe-item-search-label">Buscar insumo<input class="recipe-item-search" type="search" value="'+esc(ingredient?.name||"")+'" placeholder="Escribí el nombre…" autocomplete="off"><input class="recipe-item-ingredient" type="hidden" value="'+esc(selected)+'"><div class="recipe-item-matches"></div></label><label>Cantidad<input class="recipe-item-qty" type="number" min="0.000001" step="any" value="'+esc(item.qty??"")+'" required></label><label>Unidad<input class="recipe-item-unit" type="text" value="'+esc(item.unit||"")+'" required></label><div class="recipe-item-cost"><strong class="recipe-item-cost-value">—</strong><small class="recipe-item-cost-share">— del costo total</small></div><button type="button" class="small secondary remove-recipe-item" aria-label="Quitar insumo">Quitar</button></div>';
}
function editorIngredientCost(ingredient,item) {
  if(!ingredient)return NaN;
  const unit=u=>{const s=String(u||"").trim().toLowerCase().replace(/\s/g,"");if(["kg","kilo","kilos","kilogramo","kilogramos"].includes(s))return {d:"mass",f:1000};if(["g","gr","gramo","gramos"].includes(s))return {d:"mass",f:1};if(["l","lt","lts","litro","litros"].includes(s))return {d:"volume",f:1000};if(["ml","cc","mililitro","mililitros"].includes(s))return {d:"volume",f:1};if(["unidad","unidades","u","unid"].includes(s))return {d:"count",f:1};return {d:"other:"+s,f:1};};
  const used=unit(item.unit),pack=unit(ingredient.unit),qty=Number(ingredient.qty),usedQty=Number(String(item.qty??"").replace(",",".")),price=Number(ingredient.price);
  if(used.d!==pack.d||!(qty>0)||!(usedQty>=0)||!(price>=0))return NaN;
  return price/(qty*pack.f)*usedQty*used.f;
}
function updateRecipeCostPreview() {
  const list=$("recipe-items-list");if(!list)return;
  const ingredients=window.__appCostosRows?.ingredients||[],rows=[...list.querySelectorAll(".recipe-item-row")];
  const costs=rows.map(el=>{const id=el.querySelector(".recipe-item-ingredient").value,ing=ingredients.find(x=>(x.sync_id||("snapshot:"+x.id))===id);return editorIngredientCost(ing,{qty:el.querySelector(".recipe-item-qty").value,unit:el.querySelector(".recipe-item-unit").value});});
  const ingredientTotal=costs.reduce((sum,cost)=>sum+(Number.isFinite(cost)?cost:0),0);
  const rate=Number((window.__appCostosRows?.settings||[]).find(x=>x.key==="hourly_rate")?.value||0),minutes=Number(document.querySelector('[name="minutes"]')?.value||0),total=ingredientTotal+minutes/60*rate;
  rows.forEach((el,i)=>{el.querySelector(".recipe-item-cost-value").textContent=Number.isFinite(costs[i])?new Intl.NumberFormat("es-AR",{style:"currency",currency:"ARS"}).format(costs[i]):"—";el.querySelector(".recipe-item-cost-share").textContent=Number.isFinite(total)&&total>0&&Number.isFinite(costs[i])?(costs[i]/total*100).toLocaleString("es-AR",{maximumFractionDigits:1})+"% del costo total":"— del costo total";});
}

function openEditor(kind, row) {
  const ingredient = kind === "ingredient";
  const packaging = kind === "packaging";
  const recipe = kind === "recipe";
  const fields = ingredient ? [
    ["name","Nombre",row?.name || "","text"],["description","Descripción",row?.description || "","text"],
    ["qty","Cantidad de presentación",row?.qty ?? "","number"],["unit","Unidad",row?.unit || "kg","unit"],
    ["price","Precio de presentación",row?.price ?? "","number"]
  ] : packaging ? [
    ["name","Nombre",row?.name || "","text"],["description","Descripción",row?.description || "","text"],
    ["presentation_qty","Unidades por presentación",row?.presentation_qty ?? 1,"number"],["price","Precio de la presentación",row?.price ?? 0,"number"]
  ] : [
    ["name","Nombre",row?.name || "","text"],["description","Descripción",row?.description || "","text"],
    ["minutes","Tiempo de elaboración (min)",row?.minutes ?? 0,"number"],["yield_qty","Cantidad de rendimiento",row?.yield_qty ?? 1,"number"],
    ["yield_unit","Unidad de rendimiento",row?.yield_unit || "unidad","text"],["sale_qty","Cantidad por presentación de venta",row?.sale_qty ?? 1,"number"],
    ["sale_unit","Unidad de venta",row?.sale_unit || "unidad","text"],["portions_per_presentation","Porciones por presentación",row?.portions_per_presentation ?? 1,"number"],
    ["sale_price","Precio de venta",row?.sale_price ?? 0,"number"]
  ];
  $("editor-title").textContent = row ? (ingredient ? "Editar insumo" : packaging ? "Editar descartable o packaging" : "Editar receta") : (ingredient ? "Nuevo insumo" : packaging ? "Nuevo descartable o packaging" : "Nueva receta");
  $("editor-fields").innerHTML = fields.map(([name,label,value,type]) => {
    if (type === "unit") {
      const units = ["g","kg","l","ml","cc","unidad"];
      return '<label>'+esc(label)+'<select name="'+name+'" required>'+units.map(u=>'<option '+(u===value?"selected":"")+'>'+u+'</option>').join("")+'</select></label>';
    }
    return '<label>'+esc(label)+'<input name="'+name+'" type="'+type+'" value="'+esc(value)+'" '+(name==="name"?"required":"")+' '+(type==="number"?'min="0" step="any"':"")+'></label>';
  }).join("");
  $("editor-form").dataset.kind = kind;
  $("editor-form").dataset.syncId = row?.sync_id || "";
  $("editor-form").dataset.original = row ? JSON.stringify(row) : "";
  if (recipe) renderRecipeItems(row);
  $("recipe-items-editor").hidden = !recipe;
  $("editor-error").textContent = "";
  $("editor-dialog").showModal();
}
async function save(event) {
  event.preventDefault();
  if (saving) return;
  const form = event.currentTarget;
  const kind = form.dataset.kind;
  const ingredient = kind === "ingredient";
  const packaging = kind === "packaging";
  const recipe = kind === "recipe";
  const original = form.dataset.original ? JSON.parse(form.dataset.original) : null;
  const values = Object.fromEntries(new FormData(form).entries());
  const numeric = ingredient ? ["qty","price"] : packaging ? ["presentation_qty","price"] : ["minutes","yield_qty","sale_qty","portions_per_presentation","sale_price"];
  for (const key of numeric) values[key] = number(values[key]);
  if (!values.name.trim() || numeric.some(k => !Number.isFinite(values[k]) || values[k] < 0) || (ingredient && values.qty <= 0) || (packaging && (!Number.isInteger(values.presentation_qty) || values.presentation_qty < 1))) {
    $("editor-error").textContent = "Completá el nombre y verificá que los valores numéricos sean válidos. La cantidad del envase debe ser mayor que cero.";
    return;
  }
  const table = ingredient ? "ingredients" : packaging ? "packaging" : "recipes";
  const syncId = form.dataset.syncId || uuid();
  const now = new Date().toISOString();
  const desiredItems = !recipe ? [] : [...$("recipe-items-list").querySelectorAll(".recipe-item-row")].map(el => ({
    syncId: el.dataset.syncId || uuid(),
    ingredientValue: el.querySelector(".recipe-item-ingredient").value,
    qty: number(el.querySelector(".recipe-item-qty").value),
    unit: el.querySelector(".recipe-item-unit").value.trim()
  }));
  if (recipe && desiredItems.some(x => !x.ingredientValue || !(x.qty > 0) || !Number.isFinite(x.qty) || !x.unit)) {
    $("editor-error").textContent = "Completá el insumo, una cantidad mayor que cero y la unidad en cada fila.";
    return;
  }
  if (recipe && new Set(desiredItems.map(x=>x.ingredientValue)).size !== desiredItems.length) {
    $("editor-error").textContent = "No repitas el mismo insumo. Sumá las cantidades en una sola fila.";
    return;
  }
  const displayed = window.__appCostosRows?.[table] || [];
  if (displayed.some(r => r.name?.trim().toLocaleLowerCase("es-AR") === values.name.trim().toLocaleLowerCase("es-AR") && r.sync_id !== syncId)) {
    $("editor-error").textContent = "Ya existe un registro con ese nombre.";
    return;
  }
  let payload, history = null;
  if (ingredient) {
    payload = {name:values.name.trim(),description:values.description.trim(),qty:values.qty,unit:values.unit,price:values.price,updated:now};
    const changed = !original || basePrice(Number(original.price),Number(original.qty),original.unit) !== basePrice(values.price,values.qty,values.unit);
    if (changed) history = {table:"ingredient_prices",syncId:uuid(),payload:{ingredient_sync_id:syncId,price:basePrice(values.price,values.qty,values.unit),date:now}};
  } else if (packaging) {
    payload = {name:values.name.trim(),description:values.description.trim(),presentation_qty:values.presentation_qty,price:values.price,unit:"unidad",updated:now};
  } else {
    payload = {name:values.name.trim(),description:values.description.trim(),minutes:values.minutes,yield_qty:values.yield_qty,yield_unit:values.yield_unit.trim(),sale_qty:values.sale_qty,sale_unit:values.sale_unit.trim(),portions_per_presentation:values.portions_per_presentation,sale_price:values.sale_price,updated:now,sale_updated:original?.sale_updated || now};
    if (!original || Number(original.sale_price) !== values.sale_price) {
      payload.sale_updated = now;
      history = {table:"recipe_prices",syncId:uuid(),payload:{recipe_sync_id:syncId,price:values.sale_price,date:now}};
    }
  }
  const submitButton = form.querySelector('button[type="submit"]');
  saving = true;
  if (submitButton) submitButton.disabled = true;
  try {
    const uid = auth.currentUser.uid;
    const mainRef = doc(db,"users",uid,"records",table+"__"+syncId);
    const historyRef = history ? doc(db,"users",uid,"records",history.table+"__"+history.syncId) : null;
    const currentItems = recipe ? (window.__appCostosRows?.recipe_items || []).filter(x => x.recipe_sync_id != null && String(x.recipe_sync_id) === String(syncId)) : [];
    const desiredIds = new Set(desiredItems.map(x=>x.syncId));
    const itemWrites = [];
    for (const item of desiredItems) {
      const ingredientRow = (window.__appCostosRows?.ingredients || []).find(x => x.sync_id != null
        ? String(x.sync_id) === item.ingredientValue
        : "snapshot:"+x.id === item.ingredientValue);
      if (!ingredientRow?.sync_id) throw new Error("El insumo seleccionado no tiene un identificador sincronizado. Actualizá los datos e intentá nuevamente.");
      itemWrites.push({syncId:item.syncId,payload:{recipe_sync_id:syncId,ingredient_sync_id:ingredientRow.sync_id,qty:item.qty,unit:item.unit},existing:currentItems.find(x=>x.sync_id===item.syncId)||null,deleted:false});
    }
    for (const item of currentItems) if (!desiredIds.has(item.sync_id)) itemWrites.push({syncId:item.sync_id,payload:item,existing:item,deleted:true});
    const itemRefs = itemWrites.map(item=>({item,ref:doc(db,"users",uid,"records","recipe_items__"+item.syncId)}));
    await runTransaction(db, async tx => {
      const current = await tx.get(mainRef);
      const relatedSnapshots = [];
      for (const entry of itemRefs) relatedSnapshots.push(await tx.get(entry.ref));
      const version = current.exists() ? Number(current.data().version || 0) : 0;
      if (original && version !== Number(original._version || 0)) throw new Error("Este registro cambió desde que lo abriste. Cerrá el formulario, actualizá los datos y volvé a editarlo.");
      for (let i=0;i<itemRefs.length;i++) {
        const {item,ref}=itemRefs[i], snapshot=relatedSnapshots[i];
        const currentVersion=snapshot.exists()?Number(snapshot.data().version||0):0;
        if (item.existing && currentVersion !== Number(item.existing._version||0)) throw new Error("La lista de ingredientes cambió desde que abriste la receta. Actualizá los datos y volvé a editarla.");
      }
      tx.set(mainRef,{table,syncId,version:version+1,deleted:false,payload,updatedAt:new Date()});
      if (historyRef) tx.set(historyRef,{table:history.table,syncId:history.syncId,version:1,deleted:false,payload:history.payload,updatedAt:new Date()});
      for (let i=0;i<itemRefs.length;i++) {
        const {item,ref}=itemRefs[i], snapshot=relatedSnapshots[i];
        tx.set(ref,{table:"recipe_items",syncId:item.syncId,version:(snapshot.exists()?Number(snapshot.data().version||0):0)+1,deleted:item.deleted,payload:item.payload,updatedAt:new Date()});
      }
    });
    $("editor-dialog").close();
    $("status-message").textContent = "Cambios guardados en Firestore. Android los recibirá en su próxima sincronización.";
    $("status-message").className = "notice success";
  } catch (error) {
    console.error(error);
    $("editor-error").textContent = error?.message || "No se pudo guardar el cambio.";
  } finally {
    saving = false;
    if (submitButton) submitButton.disabled = false;
  }
}
export function initWebEditor(firebaseAuth, firestore) {
  auth = firebaseAuth;
  db = firestore;
  if ($("editor-dialog").dataset.initialized) return;
  $("editor-dialog").dataset.initialized = "1";
  $("new-ingredient-button").addEventListener("click",()=>openEditor("ingredient",null));
  $("new-recipe-button").addEventListener("click",()=>openEditor("recipe",null));
  $("new-packaging-button").addEventListener("click",()=>openEditor("packaging",null));
  $("editor-form").addEventListener("submit",save);
  $("editor-cancel").addEventListener("click",()=>$("editor-dialog").close());
  $("editor-dialog").addEventListener("click",event=>{
    if(event.target.id==="add-recipe-item"){if(!(window.__appCostosRows?.ingredients||[]).length)return;$("recipe-items-list").insertAdjacentHTML("beforeend",recipeItemMarkup({qty:"",unit:""}));updateRecipeCostPreview();}
    const match=event.target.closest(".recipe-item-match");
    if(match){const row=match.closest(".recipe-item-row"),id=match.dataset.ingredientId,selected=(window.__appCostosRows?.ingredients||[]).find(x=>(x.sync_id||("snapshot:"+x.id))===id);row.querySelector(".recipe-item-ingredient").value=id;row.querySelector(".recipe-item-search").value=selected?.name||"";row.querySelector(".recipe-item-unit").value=selected?.unit||row.querySelector(".recipe-item-unit").value;row.querySelector(".recipe-item-matches").innerHTML="";updateRecipeCostPreview();}
    if(event.target.classList.contains("remove-recipe-item")){event.target.closest(".recipe-item-row").remove();updateRecipeCostPreview();}
  });
  $("editor-dialog").addEventListener("input",event=>{
    const row=event.target.closest(".recipe-item-row");
    if(event.target.classList.contains("recipe-item-search")&&row){row.querySelector(".recipe-item-ingredient").value="";const q=event.target.value.trim().toLocaleLowerCase("es-AR"),matches=(window.__appCostosRows?.ingredients||[]).filter(x=>String(x.name||"").toLocaleLowerCase("es-AR").includes(q)).sort((a,b)=>String(a.name||"").localeCompare(String(b.name||""),"es")).slice(0,12);row.querySelector(".recipe-item-matches").innerHTML=q?matches.map(x=>'<button type="button" class="recipe-item-match" data-ingredient-id="'+esc(x.sync_id||("snapshot:"+x.id))+'">'+esc(x.name||"Sin nombre")+'</button>').join(""):"";}
    if(row||event.target.matches('[name="minutes"]'))updateRecipeCostPreview();
  });
  $("editor-dialog").addEventListener("change",event=>{if(event.target.classList.contains("recipe-item-unit"))updateRecipeCostPreview();});
  document.addEventListener("click",event=>{
    const button=event.target.closest("[data-edit]");
    if (!button) return;
    const kind=button.dataset.edit;
    const table=kind==="ingredient"?"ingredients":kind==="packaging"?"packaging":"recipes";
    const row=(window.__appCostosRows?.[table] || []).find(r=>r.sync_id===button.dataset.syncId);
    if(row) openEditor(kind,row);
  });
}
