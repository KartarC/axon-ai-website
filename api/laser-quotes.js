const { sb, requireAuth, requireRole, cors } = require('./_lib/supabase')
const { manage } = require('./_lib/quote-links')
const { isUuid } = require('./_lib/security')
const { parseHans, MAX_FILE } = require('./_lib/laser-import')
const { calculate, normalizeRates } = require('./_lib/laser-cost')
const { quotePdf } = require('./_lib/laser-pdf')
export const config = { api: { bodyParser: { sizeLimit:'3mb' } } }
function bad(message,status=400){const e=new Error(message);e.status=status;throw e}
function text(value,label,max,required=false){if(typeof value!=='string'||value.length>max||(required&&!value.trim()))bad(`Invalid ${label}.`);return value.trim()}
async function own(table,id,account){if(!isUuid(id))bad('Invalid record ID.');const rows=await sb('GET',`${table}?id=eq.${id}&account_id=eq.${account}`);if(!rows?.length)bad('Record not found.',404);return rows[0]}
async function identity(account,user){
 const read=async name=>{const rows=await sb('GET','billet_laser_profiles?account_id=eq.'+account+'&name=eq.'+name+'&order=updated_at.desc&limit=1');return rows?.[0]?.rates?._identity||null}
 return {company:await read('__identity_company'),user:await read('__identity_user_'+user)}
}
export default async function handler(req,res){
  cors(res);res.setHeader('Cache-Control','no-store')
  if(req.method==='OPTIONS')return res.status(200).end()
  try{
    const ctx=await requireAuth(req,res);if(!ctx)return
    // Separate beta module; Job Costing entitlement also grants pilot access.
    if(!ctx.account.modules.some(m=>['laser-quoting','job-costing'].includes(m)))return res.status(403).json({error:'Upgrade to enable Quoting for this shop.',code:'module_required',module:'laser-quoting'})
    if(!requireRole(ctx,['owner','admin','manager'],res))return
    const account=ctx.account.id, action=req.query.action||'quotes',body=req.body||{}
    if(action==='approval'){
      const id=req.method==='GET'?req.query.id:body.id
      if(!isUuid(id))bad('Invalid quote ID.')
      const operation=req.method==='GET'?'list':body.operation
      if(!['GET','POST'].includes(req.method)||!['list','create','revoke'].includes(operation))bad('Invalid approval action.')
      return res.status(200).json(await manage(sb,ctx,id,operation))
    }
    if(action==='draft'){
      const path=`ovrendi_quote_drafts?account_id=eq.${account}&user_id=eq.${ctx.user.id}`
      if(req.method==='GET')return res.status(200).json((await sb('GET',path))[0]||{version:0,payload:null})
      if(req.method==='POST'){
        if(!Number.isInteger(body.version)||body.version<0)bad('Invalid draft version.')
        let payload=null
        if(body.payload!==null){
          const p=body.payload;if(!p||typeof p!=='object'||JSON.stringify(p).length>45000)bad('Invalid draft.')
          if(p.import_id)await own('billet_laser_imports',p.import_id,account)
          if(p.previous_id)await own('billet_laser_quotes',p.previous_id,account)
          if(!p.values||Array.isArray(p.values)||typeof p.values!=='object')bad('Invalid draft fields.')
          const values={};for(const [key,value] of Object.entries(p.values)){
            if(!/^[a-zA-Z_]{1,40}$/.test(key)||['__proto__','constructor','prototype','reviewed'].includes(key))continue
            if(typeof value!=='string'||value.length>2000)bad('Invalid draft field.');values[key]=value
          }
          payload={import_id:p.import_id||null,previous_id:p.previous_id||null,values}
        }
        const saved=await sb('POST','rpc/ovrendi_save_draft',{p_account:account,p_user:ctx.user.id,p_version:body.version,p_payload:payload})
        if(saved.error)bad(saved.error,409)
        return res.status(200).json(saved)
      }
    }
    if(action==='source'&&req.method==='GET')return res.status(200).json(await own('billet_laser_imports',req.query.id,account))
    if(req.method==='GET'&&action==='identity')return res.status(200).json(await identity(account,ctx.user.id))
    if(req.method==='POST'&&action==='identity'){
      if(!['company','user'].includes(body.kind))bad('Choose company or user profile.')
      if(body.kind==='company'&&!requireRole(ctx,['owner','admin'],res))return
      const input=body.details||{},details={}
      for(const [key,max] of [['name',100],['address',250],['email',100],['phone',50],['website',120],['title',80]])details[key]=text(input[key]||'',key,max,key==='name')
      if(details.email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(details.email))bad('Enter a valid contact email.')
      const name=body.kind==='company'?'__identity_company':'__identity_user_'+ctx.user.id
      const existing=await sb('GET','billet_laser_profiles?account_id=eq.'+account+'&name=eq.'+name+'&order=updated_at.desc&limit=1')
      const record={name,rates:{_identity:details},updated_at:new Date().toISOString()}
      if(existing?.length)await sb('PATCH','billet_laser_profiles?id=eq.'+existing[0].id+'&account_id=eq.'+account,record)
      else await sb('POST','billet_laser_profiles',{account_id:account,...record})
      return res.status(200).json(details)
    }
    if(req.method==='GET'&&action==='pdf'){
      const quote=await own('billet_laser_quotes',req.query.id,account)
      const pdf=await quotePdf(quote)
      return res.status(200).json({filename:'LQ-'+quote.family_id.slice(0,8).toUpperCase()+'-R'+quote.revision+'.pdf',base64:pdf.toString('base64')})
    }
    if(req.method==='GET'&&action==='profiles')return res.status(200).json((await sb('GET',`billet_laser_profiles?account_id=eq.${account}&order=name.asc`)).filter(p=>!p.name.startsWith('__identity_')&&!p.rates._profile?.archived))
    if(req.method==='POST'&&action==='profiles'){
      if(!requireRole(ctx,['owner','admin'],res))return
      if(body.operation==='archive'){
        const previous=await own('billet_laser_profiles',body.id,account);if(previous.name.startsWith('__identity_'))bad('Use the identity profile editor.');
        return res.status(200).json((await sb('PATCH',`billet_laser_profiles?id=eq.${body.id}&account_id=eq.${account}`,{rates:{...previous.rates,_profile:{...previous.rates._profile,archived:true,is_default:false}},updated_at:new Date().toISOString()}))[0])
      }
      const name=text(body.name,'profile name',100,true),rates=require('./_lib/laser-cost').normalizeProfileRates(body.rates,body.profile?.kind||'shop')
      if(name.startsWith('__identity_'))bad('Reserved profile name.');
      const meta=body.profile||{kind:'shop'}
      if(!['shop','customer','machine','gas','electricity','material'].includes(meta.kind))bad('Choose a profile type.')
      rates._profile={kind:meta.kind,customer_id:null,machine_id:null}
      if(meta.kind==='material'){
        const {purchaseSheetPrice}=require('./_lib/laser-cost');
        const number=(key,positive=true)=>{const v=String(meta[key]??'');if(!/^\d+(?:\.\d{1,8})?$/.test(v)||!Number.isFinite(+v)||+v>1e8||(positive?+v<=0:+v<0))bad('Invalid material '+key+'.');return v};
        const material=text(meta.material||'','material name',100,true),purchaseTotal=number('purchaseTotal',false),purchaseSheets=number('purchaseSheets'),width=number('width'),height=number('height');
        if(!Number.isInteger(+purchaseSheets))bad('Material purchase sheet count must be a whole number.');
        if(!['in','mm'].includes(meta.units))bad('Choose material dimension units.');
        rates._profile.material=material;Object.assign(rates._profile,{purchaseTotal,purchaseSheets,width,height,units:meta.units});
        rates.method='shop';rates.materialMode='sheet';rates.sheetPrice=purchaseSheetPrice(purchaseTotal,purchaseSheets);
      }
      if(meta.kind==='gas')rates._profile.gas=text(meta.gas||'','gas type',30,meta.is_default===true).toUpperCase()
      if(meta.is_default&&!['gas','electricity'].includes(meta.kind))bad('Defaults are supported for gas and electricity profiles.')
      rates._profile.is_default=meta.is_default===true
      if(meta.is_default){const all=await sb('GET',`billet_laser_profiles?account_id=eq.${account}`);if(all.some(p=>p.id!==body.id&&!p.rates._profile?.archived&&p.rates._profile?.is_default&&p.rates._profile.kind===meta.kind&&p.rates.currency===rates.currency&&(meta.kind!=='gas'||p.rates._profile.gas===rates._profile.gas)))bad('A default already exists for this gas or electricity and currency. Edit that profile, or turn off its default first.')}
      for(const [key,kind] of [['customer_id','customer'],['machine_id','machine']])if(meta[key]){
        const parent=await own('billet_laser_profiles',meta[key],account)
        if(parent.rates._profile?.kind!==kind)bad('Invalid profile association.')
        rates._profile[key]=parent.id
      }
      for(const [key,kind] of [['gas_profile_id','gas'],['electricity_profile_id','electricity']])if(['machine','customer'].includes(meta.kind)&&meta[key]){
        const linked=await own('billet_laser_profiles',meta[key],account);if(linked.rates._profile?.kind!==kind||linked.rates._profile?.archived)bad('Choose an active '+kind+' profile.');if(linked.rates.currency!==rates.currency)bad('Linked profiles must use the same currency.');rates._profile[key]=linked.id;
      }
      if(meta.kind==='machine'&&meta.asset_id){const machine=await own('machines',meta.asset_id,account);rates._profile.asset_id=machine.id;}
      if(meta.kind==='customer'){
        rates._profile.customer=text(meta.customer||name,'customer',160,true)
        rates._profile.terms=text(meta.terms||'','terms',2000)
        const days=Number(meta.valid_days||30);if(!Number.isInteger(days)||days<1||days>365)bad('Invalid validity.')
        rates._profile.valid_days=days
      }
      if(body.id){const previous=await own('billet_laser_profiles',body.id,account);if(previous.name.startsWith('__identity_'))bad('Use the identity profile editor.');return res.status(200).json((await sb('PATCH',`billet_laser_profiles?id=eq.${body.id}&account_id=eq.${account}`,{name,rates,updated_at:new Date().toISOString()}))[0])}
      return res.status(201).json((await sb('POST','billet_laser_profiles',{account_id:account,name,rates}))[0])
    }
    if(req.method==='GET'&&action==='quotes'){
      if(req.query.id)return res.status(200).json(await own('billet_laser_quotes',req.query.id,account))
      const offset=Number(req.query.offset||0);if(!Number.isSafeInteger(offset)||offset<0)bad('Invalid quote page.');
      return res.status(200).json(await sb('GET',`billet_laser_quotes?account_id=eq.${account}&select=id,family_id,revision,customer,reference,status,created_at,issued_at,valid_days,result->price,result->currency&order=created_at.desc,id.desc&limit=100&offset=${offset}`))
    }
    if(req.method==='POST'&&action==='import'){
      if(typeof body.file!=='string'||body.file.length>Math.ceil(MAX_FILE/3)*4||body.file.length%4!==0||! /^[A-Za-z0-9+/]*={0,2}$/.test(body.file))bad('Invalid file. Upload a Han’s workbook under 2 MB.')
      const source=await parseHans(Buffer.from(body.file,'base64'),text(body.name,'filename',160,true))
      const existing=await sb('GET',`billet_laser_imports?account_id=eq.${account}&sha256=eq.${source.hash}&limit=1`)
      if(existing?.length)return res.status(200).json({...existing[0],duplicate:true})
      try {
        const row=(await sb('POST','billet_laser_imports',{account_id:account,created_by:ctx.user.id,sha256:source.hash,source}))[0]
        return res.status(201).json(row)
      } catch(error) {
        // A concurrent upload of the same source may have won the unique-key race.
        const duplicate=await sb('GET',`billet_laser_imports?account_id=eq.${account}&sha256=eq.${source.hash}&limit=1`)
        if(duplicate?.length)return res.status(200).json({...duplicate[0],duplicate:true})
        throw error
      }
    }
    if(req.method==='POST'&&(action==='calculate'||action==='save')){
      const imported=await own('billet_laser_imports',body.import_id,account)
      const result=calculate(imported.source,body.rates)
      if(action==='calculate')return res.status(200).json(result)
      if(body.reviewed!==true)bad('Confirm the imported quantities, units, currency and warnings before saving.')
      if(!result.complete)bad('Complete the missing costing settings before saving.')
      if(!isUuid(body.request_id))bad('Missing save request ID.')
      if(body.previous_id&&!isUuid(body.previous_id))bad('Invalid previous quote ID.')
      result.identity=await identity(account,ctx.user.id)
      result.profiles={}
      for(const [key,kind] of [['customer_id','customer'],['machine_id','machine']])if(body[key]){
        const profile=await own('billet_laser_profiles',body[key],account)
        if(profile.rates._profile?.kind!==kind)bad('Invalid quote profile.')
        result.profiles[key]={id:profile.id,name:profile.name,configuration:profile.rates}
      }
      const details={customer:text(body.customer,'customer',160,true),reference:text(body.reference||'','reference',160),terms:text(body.terms||'','terms',2000),valid_days:body.valid_days??30}
      if(!Number.isInteger(details.valid_days)||details.valid_days<1||details.valid_days>365)bad('Quote validity must be 1–365 days.')
      const saved=await sb('POST','rpc/billet_laser_save',{p_account:account,p_user:ctx.user.id,p_id:body.request_id,p_import:imported.id,p_previous:body.previous_id||null,p_details:details,p_result:result})
      if(saved.error)bad(saved.error,409)
      return res.status(201).json(saved)
    }
    if(req.method==='POST'&&action==='status'){
      if(!isUuid(body.id)||!['issued','accepted','declined','expired'].includes(body.status))bad('Invalid quote transition.')
      const row=await sb('POST','rpc/billet_laser_status',{p_account:account,p_id:body.id,p_status:body.status})
      if(row.error)bad(row.error,409)
      return res.status(200).json(row)
    }
    return res.status(405).json({error:'Unsupported quotation action.'})
  }catch(e){if(!e.status)console.error('Laser Quoting request failed');return res.status(e.status||500).json({error:e.status?e.message:'Laser Quoting could not complete this request. Please retry.'})}
}
