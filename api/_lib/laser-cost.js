const Decimal = require('decimal.js')
const D = Decimal.clone({ precision:32, rounding:Decimal.ROUND_HALF_UP })
function bad(message) { const e=new Error(message); e.status=400; throw e }
const numeric=['loanMonthlyPayment','loanMonthlyHours','sheetSetupMinutes','maxSheetWidthMm','maxSheetLengthMm','laserOutputKw','ratedElectricalKw','refillVolume','refillBottles','requestedQuantity','loadPerSheet','unloadPerSheet','exchangePerRun','partSetupMinutes','overlapPct','attendancePct','idlePowerKw','gasPressureBar','nozzleDiameterMm','headHeightMm','packVolume','operatorHourly','loadingMinutes','sheetPrice','pricePerKg','density','remnantCredit','machineHourly','setupMinutes','setupHourly','laborMinutes','laborHourly','otherCost','packPrice','bottles','volumePerBottle','usablePct','gasUnitPrice','gasFlowLmin','pierceFlowLmin','purgeSeconds','gasManualCost','powerKw','energyPrice','electricityManualCost','percentage','minimumCharge']
const choices={ method:['shop','hans'],materialMode:['sheet','kg','customer'],gasMode:['pack','unit','manual','included'],electricityMode:['estimate','manual','included'],pricing:['margin','markup'] }
function normalizeRates(input) {
  if (!input || typeof input!=='object' || Array.isArray(input)) bad('Enter costing settings.')
  const r={}
  for(const [key,options]of Object.entries({loanMode:['excluded','monthly'],refillBasis:['same','different'],machineType:['unspecified','fiber','co2','plasma','other'],tableMode:['unspecified','single','dual'],automation:['unspecified','none','load','load_unload'],gasVolumeUnit:['m3','litres']})){r[key]=input[key]||options[0];if(!options.includes(r[key]))bad('Invalid '+key+'.')}
  r.gasVolumeBasis=input.gasVolumeBasis||'bottle';if(!['bottle','pack'].includes(r.gasVolumeBasis))bad('Choose gas volume basis.')
  for (const [key,allowed] of Object.entries(choices)) { if (!allowed.includes(input[key])) bad(`Choose ${key}.`); r[key]=input[key] }
  if (!['CAD','USD','EUR','GBP'].includes(input.currency)) bad('Choose a supported currency. Currency conversion is not automatic.')
  r.currency=input.currency
  for (const key of numeric) {
    const v=input[key]
    if (v==null || v==='') {r[key]=null;continue}
    if (!['string','number'].includes(typeof v) || !/^\d+(?:\.\d{1,8})?$/.test(String(v)) || !Number.isFinite(+v) || +v>1e8) bad(`Invalid ${key}; use a non-negative number with at most 8 decimal places.`)
    r[key]=new D(v).toString()
  }
  for (const key of ['gasReason','electricityReason','nozzleType','flowReference','machineModel','machineNotes','gasVendor']) { if (input[key]!=null && typeof input[key]!=='string') bad(`Invalid ${key}.`);r[key]=(input[key]||'').trim().slice(0,300) }
  if (r.usablePct!==null && (+r.usablePct<=0 || +r.usablePct>100)) bad('Usable gas must be greater than 0% and at most 100%.')
  if(r.refillBottles!==null&&(!Number.isInteger(+r.refillBottles)||+r.refillBottles<1))bad('Refill bottle count must be a positive whole number.');
  if (r.bottles!==null && (!Number.isInteger(+r.bottles)||+r.bottles<1)) bad('Bottle count must be a positive whole number.')
  if (r.percentage!==null && (r.pricing==='margin'?+r.percentage>=100:+r.percentage>1000)) bad('Margin must be below 100%; markup must not exceed 1000%.')
  if(r.requestedQuantity!==null&&(!Number.isInteger(+r.requestedQuantity)||+r.requestedQuantity<1))bad('Requested quantity must be a positive whole number.');
  for(const key of ['overlapPct','attendancePct'])if(r[key]!==null&&+r[key]>100)bad(key+' cannot exceed 100%.');
  return r
}
function calculateBase(source, input) {
  const rates=normalizeRates(input), missing=[], warnings=[...(source.warnings||[])], components=[], usage={}
  const get=(key,label,positive=false)=>{if(rates[key]===null || (positive && +rates[key]===0)){missing.push(label);return null};return new D(rates[key])}
  const add=(name,value)=>{components.push({name,amount:value===null?null:value.toDecimalPlaces(2).toNumber()})}
  if (rates.method==='hans') {
    for (const [key,name] of [['material','Han’s material charge'],['cutting','Han’s cutting charge'],['piercing','Han’s piercing charge'],['travel','Han’s travel charge']]) add(name,new D(source.charges[key]))
    warnings.push('Han’s amounts are configured charges, not verified production costs. Confirm the selected currency and which expenses those charges already include.')
  } else {
    let material=null
    if (rates.materialMode==='customer') material=new D(0)
    if (rates.materialMode==='sheet') {const price=get('sheetPrice','Sheet price'); if(price)material=price.times(source.sheetCount)}
    if (rates.materialMode==='kg') {const price=get('pricePerKg','Material price per kg'),density=get('density','Material density in g/cm³',true);if(price&&density){const kg=new D(source.sheetWidthMm).times(source.sheetHeightMm).times(source.thicknessMm).times(density).div(1e6).times(source.sheetCount);usage.sheetKg=kg.toDecimalPlaces(6).toNumber();material=kg.times(price)}}
    const credit=get('remnantCredit','Remnant credit (enter 0 if none)')
    if (material&&credit) {if(credit.gt(material))bad('Remnant credit cannot exceed material cost.');material=material.minus(credit)}else material=null
    add('Material',material)
    const hourly=get('machineHourly','Machine hourly cost, excluding separately entered expenses')
    add('Machine processing',hourly?hourly.times(source.totalSeconds).div(3600):null)
    for(const [name,minutesKey,hourlyKey] of [['Setup','setupMinutes','setupHourly'],['Additional labor','laborMinutes','laborHourly']]){
      const minutes=get(minutesKey,name+' minutes (enter 0 if none)')
      const rate=minutes&&minutes.isZero()?new D(0):get(hourlyKey,name+' hourly cost')
      add(name,minutes&&rate?minutes.times(rate).div(60):null)
    }
  }
  // New optional inputs preserve historical quote calculations when absent.
  const loading=new D(rates.loadingMinutes||0), operator= rates.operatorHourly===null?null:new D(rates.operatorHourly)
  if(operator!==null || loading.gt(0)) {
    const minutes=new D(source.totalSeconds).div(60).plus(loading)
    usage.operatorMinutes=minutes.toDecimalPlaces(6).toNumber()
    usage.loadingMinutes=loading.toNumber()
    if(operator===null)missing.push('Operator cost per hour (enter 0 only if included elsewhere)')
    add('Operator labor (processing + loading)',operator===null?null:minutes.times(operator).div(60))
    if(operator && operator.gt(0))warnings.push('Operator labor covers report processing plus loading time. Exclude this labor from machine rates, setup, additional labor and Han’s charges to avoid counting it twice. Loading time does not add machine or electricity charges.')
  }
  let gas=null
  if(rates.gasMode==='included') {gas=new D(0);if(!rates.gasReason)missing.push('Reason gas is included elsewhere or excluded');warnings.push('Gas is included elsewhere or excluded: '+rates.gasReason)}
  else if(rates.gasMode==='manual') gas=get('gasManualCost','Manual gas charge')
  else {
    let unit=null
    if(rates.gasMode==='unit')unit=get('gasUnitPrice','Gas price per standard m³')
    else {
      const pack=get('packPrice','Bottle pack refill price'),bottles=get('bottles','Bottles per pack',true),volume=rates.gasVolumeBasis==='pack'?get('packVolume','Gas volume for the whole pack in the selected units',true):get('volumePerBottle','Gas volume per bottle in the selected units',true),usable=get('usablePct','Usable gas percentage',true)
      let supplied=volume?(rates.gasVolumeBasis==='pack'?volume:bottles?bottles.times(volume):null):null;if(rates.refillBasis==='different'){supplied=get('refillVolume','Total gas volume supplied by this refill',true);get('refillBottles','Number of bottles covered by the refill price',true)}
      if(pack&&bottles&&supplied&&usable){const available=supplied.times(usable).div(100).div(rates.gasVolumeUnit==='litres'?1000:1);usage.packUsableM3=available.toDecimalPlaces(6).toNumber();unit=pack.div(available)}
    }
    const cut=get('gasFlowLmin','Cutting gas flow in standard L/min'),pierce=get('pierceFlowLmin','Piercing gas flow in standard L/min'),purge=get('purgeSeconds','Additional gas-on seconds (enter 0 if none)')
    if(unit&&cut&&pierce&&purge){const volume=cut.times(new D(source.cuttingSeconds).plus(purge)).plus(pierce.times(source.piercingSeconds)).div(60000);usage.gasM3=volume.toDecimalPlaces(6).toNumber();usage.gasPerM3=unit.toDecimalPlaces(6).toNumber();gas=volume.times(unit)}
  }
  if(['pack','unit'].includes(rates.gasMode)&&(!rates.flowReference||!rates.nozzleType||rates.gasPressureBar===null||rates.nozzleDiameterMm===null||rates.headHeightMm===null))warnings.push('Gas flow is an entered estimate. Record cutting pressure, nozzle diameter/type, head stand-off and a measured or manufacturer flow reference to verify it for this job.');
  add('Gas',gas)
  if(gas&&gas.gt(0)&&gas.lt('0.005'))warnings.push('Gas cost is below one cent and rounds to $0.00. Check the supplier volume units and whether the volume is per bottle or per pack.')
  if(rates.method==='shop'&&rates.machineHourly==='0')warnings.push('Machine processing is $0 because the machine hourly rate is zero. Confirm it is included elsewhere.')
  let electricity=null
  if(rates.electricityMode==='included'){electricity=new D(0);if(!rates.electricityReason)missing.push('Reason electricity is included elsewhere or excluded');warnings.push('Electricity is included elsewhere or excluded: '+rates.electricityReason)}
  else if(rates.electricityMode==='manual')electricity=get('electricityManualCost','Manual electricity charge')
  else {const kw=get('powerKw','Average electrical input kW'),tariff=get('energyPrice','Electricity price per kWh');if(kw&&tariff){const setup=rates.method==='shop'&&rates.setupMinutes!==null?new D(rates.setupMinutes).times(60):new D(0);const kwh=kw.times(new D(source.totalSeconds).plus(setup)).div(3600);usage.energyKwh=kwh.toDecimalPlaces(6).toNumber();electricity=kwh.times(tariff)}}
  add('Electricity',electricity)
  add('Other operations / overhead',get('otherCost','Other costs (enter 0 if none)'))
  const percentage=get('percentage','Margin or markup percentage'),minimum=get('minimumCharge','Minimum selling charge (enter 0 if none)')
  let basis=null,price=null,margin=null
  if(!missing.length&&components.every(c=>c.amount!==null)){
    const total=components.reduce((sum,c)=>sum.plus(c.amount),new D(0))
    const raw=rates.pricing==='margin'?total.div(new D(1).minus(percentage.div(100))):total.times(new D(1).plus(percentage.div(100)))
    const sell=D.max(raw,minimum).toDecimalPlaces(2)
    usage.priceBeforeMinimum=raw.toDecimalPlaces(2).toNumber();usage.minimumApplied=minimum.gt(raw)?minimum.toNumber():0;
    basis=total.toNumber();price=sell.toNumber();margin=sell.isZero()?null:sell.minus(total).div(sell).times(100).toDecimalPlaces(2).toNumber()
    if(sell.gt(1e9))bad('Quote exceeds the supported amount.')
  }
  return {version:1,rates,components,usage,missing:[...new Set(missing)],warnings,complete:missing.length===0,basis,price,margin,currency:rates.currency,quantity:source.parts.reduce((n,p)=>n+p.nested,0)}
}
function normalizeProfileRates(input,kind){
 const scoped={machine:['loanMode','loanMonthlyPayment','loanMonthlyHours','sheetSetupMinutes','setupMinutes','laserOutputKw','ratedElectricalKw','maxSheetWidthMm','maxSheetLengthMm','machineNotes','gasVendor','refillBasis','refillVolume','refillBottles','machineType','machineModel','tableMode','automation','machineHourly','operatorHourly','setupHourly','laborHourly','powerKw','idlePowerKw','loadPerSheet','unloadPerSheet','exchangePerRun','overlapPct','attendancePct','gasMode','gasVolumeBasis','gasVolumeUnit','packVolume','packPrice','bottles','volumePerBottle','usablePct','gasUnitPrice','gasFlowLmin','pierceFlowLmin','purgeSeconds','gasManualCost','gasReason','gasPressureBar','nozzleDiameterMm','headHeightMm','nozzleType','flowReference','electricityMode','energyPrice','electricityManualCost','electricityReason'],gas:['gasVendor','refillBasis','refillVolume','refillBottles','gasMode','gasVolumeUnit','gasVolumeBasis','packVolume','packPrice','bottles','volumePerBottle','usablePct','gasUnitPrice','gasFlowLmin','pierceFlowLmin','purgeSeconds','gasManualCost','gasReason','gasPressureBar','nozzleDiameterMm','headHeightMm','nozzleType','flowReference','machineModel'],electricity:['electricityMode','powerKw','energyPrice','electricityManualCost','electricityReason']}[kind];
 if(!scoped)return normalizeRates(input);
 const selected={currency:input?.currency,method:'shop',materialMode:'sheet',gasMode:'pack',electricityMode:'estimate',pricing:'margin'};
 for(const key of scoped)if(input?.[key]!==undefined)selected[key]=input[key];
 return normalizeRates(selected);
}
function calculateProduction(source,input){
 const r=normalizeRates(input);if(r.requestedQuantity===null)return calculateBase(source,input);
 if(source.parts.length!==1)bad('Quantity planning requires a single part type. Import a separate nest for each part type.');
 if(r.method!=='shop')bad('Choose Shop cost estimate for requested-quantity planning.');
 const nested=source.parts[0].nested;if(!(nested>0))bad('The report must contain nested parts.');
 const runs=Math.ceil(+r.requestedQuantity/nested),produced=runs*nested,sheets=runs*source.sheetCount;
 const required=['loadPerSheet','unloadPerSheet','exchangePerRun','partSetupMinutes','overlapPct','attendancePct','operatorHourly','machineHourly'];
 if(r.electricityMode==='estimate')required.push('idlePowerKw','powerKw');
 const labels={loadPerSheet:'Loading minutes per sheet',unloadPerSheet:'Unloading minutes per sheet',exchangePerRun:'Table exchange minutes per nest',partSetupMinutes:'Per-part setup / handling minutes',overlapPct:'Handling overlap percentage',attendancePct:'Operator attendance percentage',idlePowerKw:'Electrical input during setup / handling',operatorHourly:'Operator hourly cost',machineHourly:'Machine hourly overhead',powerKw:'Electrical input during processing'};
 const missing=required.filter(k=>r[k]===null).map(k=>labels[k]+' (enter 0 only if none or included elsewhere)');
 if(r.tableMode==='unspecified')missing.push('Choose single or dual table');
 if(r.machineType==='unspecified')missing.push('Choose machine type');
 if(r.automation==='unspecified')missing.push('Choose automation configuration');
 if(r.tableMode!=='dual'&&+r.overlapPct>0)bad('Handling overlap is only supported for dual exchange tables.');
 const cut=new D(source.totalSeconds).div(60).times(runs),handling=new D(r.loadPerSheet||0).plus(r.unloadPerSheet||0).times(sheets),exchange=new D(r.exchangePerRun||0).times(runs),partWork=new D(r.partSetupMinutes||0).times(produced);
 const overlap=D.min(new D(source.totalSeconds).div(60),new D(r.loadPerSheet||0).plus(r.unloadPerSheet||0).times(source.sheetCount)).times(Math.max(0,runs-1)).times(r.overlapPct||0).div(100);
 const sheetWork=new D(r.sheetSetupMinutes||0).times(sheets);
 const elapsed=cut.plus(sheetWork).plus(handling).plus(exchange).plus(partWork).plus(r.setupMinutes||0).minus(overlap);
 const operatorMinutes=sheetWork.plus(cut.times(r.attendancePct||0).div(100)).plus(handling).plus(exchange).plus(partWork);
 const scaled={...source,sheetCount:sheets,cuttingSeconds:source.cuttingSeconds*runs,piercingSeconds:source.piercingSeconds*runs,totalSeconds:source.totalSeconds*runs,parts:[{...source.parts[0],nested:+r.requestedQuantity}]};
 const result=calculateBase(scaled,{...input,requestedQuantity:'',machineHourly:'0',powerKw:'0',loadingMinutes:'0',purgeSeconds:r.purgeSeconds===null?'':new D(r.purgeSeconds).times(runs).toString()});
 if(r.machineHourly==='0')result.warnings.push('Machine overhead is $0. Confirm it is included elsewhere before issuing this quote.');
 result.rates=r;result.missing.push(...missing);result.warnings=result.warnings.filter(w=>!w.startsWith('Machine processing is $0')&&!w.startsWith('Operator labor covers')&&!w.includes('This quote covers nested quantities only.'));
 const replace=(name,value)=>{const c=result.components.find(x=>x.name===name);if(c)c.amount=value===null?null:value.toDecimalPlaces(2).toNumber();else result.components.push({name,amount:value===null?null:value.toDecimalPlaces(2).toNumber()})};
 replace('Machine processing',r.machineHourly===null?null:elapsed.times(r.machineHourly).div(60));
 replace('Operator labor (processing + loading)',r.operatorHourly===null?null:operatorMinutes.times(r.operatorHourly).div(60));
 if(r.electricityMode==='estimate'){const kwh=cut.times(r.powerKw||0).plus(elapsed.minus(cut).times(r.idlePowerKw||0)).div(60);replace('Electricity',r.powerKw===null||r.idlePowerKw===null||r.energyPrice===null?null:kwh.times(r.energyPrice));result.usage.energyKwh=kwh.toDecimalPlaces(6).toNumber()}
 result.production={requested:+r.requestedQuantity,partsPerNest:nested,runs,sheets,produced,extra:produced-Number(r.requestedQuantity),processingMinutes:cut.toDecimalPlaces(6).toNumber(),handlingMinutes:handling.toNumber(),partSetupMinutes:partWork.toNumber(),sheetSetupMinutes:sheetWork.toNumber(),overlapMinutes:overlap.toDecimalPlaces(6).toNumber(),machineMinutes:elapsed.toDecimalPlaces(6).toNumber()};
 result.usage.operatorMinutes=operatorMinutes.toDecimalPlaces(6).toNumber();result.usage.loadingMinutes=handling.toNumber();
 result.warnings.push('Quantity plan repeats complete nests. Material, cutting, piercing and purge cover every run, including extra parts. One-time setup stays fixed; per-part work covers all produced parts. Handling overlap reduces elapsed machine time, not operator work. Manual gas/power and other overhead are whole-job amounts.');
 result.complete=!result.missing.length&&result.components.every(c=>c.amount!==null);result.basis=null;result.price=null;result.margin=null;delete result.usage.priceBeforeMinimum;delete result.usage.minimumApplied;
 if(result.complete){const total=result.components.reduce((a,c)=>a.plus(c.amount),new D(0)),raw=r.pricing==='margin'?total.div(new D(1).minus(new D(r.percentage).div(100))):total.times(new D(1).plus(new D(r.percentage).div(100))),price=D.max(raw,r.minimumCharge).toDecimalPlaces(2);if(price.gt(1e9))bad('Quote exceeds the supported amount.');result.basis=total.toNumber();result.price=price.toNumber();result.margin=price.isZero()?null:price.minus(total).div(price).times(100).toDecimalPlaces(2).toNumber();result.usage.priceBeforeMinimum=raw.toDecimalPlaces(2).toNumber();result.usage.minimumApplied=new D(r.minimumCharge).gt(raw)?+r.minimumCharge:0}
 return result;
}
function calculate(source,input){
 // A selected machine's per-sheet handling also applies when pricing one imported nest.
 if(!input.requestedQuantity&&source.parts.length===1&&['loadPerSheet','unloadPerSheet','sheetSetupMinutes'].some(k=>Number(input[k])>0))input={...input,requestedQuantity:String(source.parts[0].nested)};
 const result=calculateProduction(source,input),r=result.rates;
 if(r.machineNotes)result.warnings.push('Machine assumptions: '+r.machineNotes);
 if(r.maxSheetWidthMm&&r.maxSheetLengthMm){const w=+r.maxSheetWidthMm,l=+r.maxSheetLengthMm,a=source.sheetWidthMm,b=source.sheetHeightMm;if(!((a<=w&&b<=l)||(a<=l&&b<=w)))result.missing.push('Imported sheet exceeds the selected machine sheet limit. Choose compatible stock or a different machine.');}
 if(r.loanMode==='monthly'){
  if(r.method!=='shop')bad('Use Shop cost estimate when adding monthly loan recovery.');
  if(r.loanMonthlyPayment===null)result.missing.push('Monthly machine loan payment');
  if(r.loanMonthlyHours===null||+r.loanMonthlyHours===0)result.missing.push('Expected monthly machine hours, greater than zero');
  const minutes=result.production?.machineMinutes??new D(source.totalSeconds).div(60).plus(r.setupMinutes||0).plus(r.loadingMinutes||0).toNumber();
  let cost=null;if(r.loanMonthlyPayment!==null&&+r.loanMonthlyHours>0){const hourly=new D(r.loanMonthlyPayment).div(r.loanMonthlyHours);cost=hourly.times(minutes).div(60).toDecimalPlaces(2).toNumber();result.usage.loanHourlyRecovery=hourly.toDecimalPlaces(6).toNumber();result.usage.loanMachineMinutes=minutes;}
  result.components.push({name:'Machine loan payment recovery (optional)',amount:cost});
  result.warnings.push('Loan recovery allocates the monthly payment across expected machine hours. Exclude it from machine overhead if charged here. This is a pricing allowance, not accounting depreciation or interest expense.');
 }
 if(result.missing.length){result.complete=false;result.basis=null;result.price=null;result.margin=null;delete result.usage.priceBeforeMinimum;delete result.usage.minimumApplied;}
 else if(r.loanMode==='monthly'&&result.complete){const total=result.components.reduce((sum,c)=>sum.plus(c.amount),new D(0)),raw=r.pricing==='margin'?total.div(new D(1).minus(new D(r.percentage).div(100))):total.times(new D(1).plus(new D(r.percentage).div(100))),price=D.max(raw,r.minimumCharge).toDecimalPlaces(2);if(price.gt(1e9))bad('Quote exceeds the supported amount.');result.basis=total.toNumber();result.price=price.toNumber();result.margin=price.isZero()?null:price.minus(total).div(price).times(100).toDecimalPlaces(2).toNumber();result.usage.priceBeforeMinimum=raw.toDecimalPlaces(2).toNumber();result.usage.minimumApplied=new D(r.minimumCharge).gt(raw)?+r.minimumCharge:0;}
 return result;
}
module.exports={calculate,normalizeRates,normalizeProfileRates,purchaseSheetPrice:(total,sheets)=>new D(total).div(sheets).toDecimalPlaces(8).toString()}
