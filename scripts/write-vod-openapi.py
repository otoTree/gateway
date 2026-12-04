"""Generate the checked-in VOD incremental API contract (stdlib only)."""
import json
from pathlib import Path
schemas={
 'Resource':{'type':'object','required':['id','status'],'properties':{'id':{'type':'string'},'status':{'type':'string'},'operation_id':{'type':['string','null']},'library_id':{'type':['string','null']},'group_id':{'type':['string','null']},'name':{'type':['string','null']},'asset_type':{'type':['string','null']},'upstream_asset_id':{'type':['string','null']},'h5_link':{'type':'string','format':'uri'},'verified_group_id':{'type':['string','null']},'error':{'type':['object','null']},'billing':{'type':'object'}}},
 'VideoTask':{'allOf':[{'$ref':'#/components/schemas/Resource'},{'type':'object','properties':{'stage':{'type':'string'},'query_url':{'type':'string'},'outputs':{'type':'array','items':{'type':'object','properties':{'type':{'enum':['video','image']},'usage':{'enum':['result','last_frame']},'url':{'type':'string','format':'uri'},'expires_at':{'type':['string','null']},'storage_mode':{'enum':['temporary','permanent']}}}},'usage':{'type':['object','null']},'billing':{'type':'object','properties':{'status':{'type':'string'},'reconciliation':{'type':'string'},'estimated_credits':{'type':'number'},'material_estimated_credits':{'type':'number'},'aggregate_estimated_credits':{'type':'number'},'captured_credits':{'type':'number'}}}}}]},
 'Error':{'type':'object','properties':{'error':{'type':'object','properties':{'code':{'type':'string'},'message':{'type':'string'}}}}},
 'Source':{'oneOf':[{'type':'object','required':['type','id'],'additionalProperties':False,'properties':{'type':{'const':'asset'},'id':{'type':'string'}}},{'type':'object','required':['type','url'],'additionalProperties':False,'properties':{'type':{'const':'url'},'url':{'type':'string','format':'uri','maxLength':8192}}}]},
 'PlatformVideo':{'type':'object','required':['model'],'additionalProperties':False,'properties':{'model':{'type':'string'},'input_format':{'const':'platform'},'prompt':{'type':'string','maxLength':20000},'asset_library_key':{'type':'string'},'references':{'type':'array','items':{'type':'object','required':['kind','source'],'additionalProperties':False,'properties':{'kind':{'enum':['image','video','audio']},'role':{'enum':['reference','first_frame','last_frame'],'default':'reference'},'source':{'$ref':'#/components/schemas/Source'},'group_id':{'type':'string'}}}},'output':{'type':'object','additionalProperties':False,'properties':{'duration':{'oneOf':[{'type':'integer','minimum':1},{'const':'auto'}]},'resolution':{'type':'string','description':'Use the enabled model capability/price intersection'},'aspect_ratio':{'enum':['16:9','9:16','1:1','4:3','3:4','21:9','adaptive']},'audio':{'type':'boolean'},'storage_mode':{'enum':['temporary','permanent']},'watermark':{'type':'boolean'}}},'options':{'type':'object','additionalProperties':False,'properties':{'mode':{'enum':['generate','draft','finalize','edit','extend'],'default':'generate'},'draft_task_id':{'type':'string'},'enhance_prompt':{'type':'boolean'},'return_last_frame':{'type':'boolean'}}},'metadata':{'type':'object'}}},
 'NativeVideo':{'type':'object','additionalProperties':False,'required':['model','input_format','vod'],'properties':{'model':{'type':'string'},'input_format':{'const':'vod'},'asset_library_key':{'type':'string'},'metadata':{'type':'object'},'vod':{'type':'object','additionalProperties':False,'properties':{'Prompt':{'type':'string'},'ModelName':{'const':'wand-vega-video'},'ModelVersion':{'type':'string'},'SubAppId':{'type':'integer'},'FileInfos':{'type':'array','items':{'type':'object','additionalProperties':False,'required':['Type','Url','Category'],'properties':{'Type':{'const':'Url'},'Url':{'type':'string'},'Category':{'enum':['Image','Video','Audio']},'Usage':{'enum':['Reference','FirstFrame','LastFrame']}}}},'OutputConfig':{'type':'object','additionalProperties':False,'properties':{'Duration':{'type':'integer'},'Resolution':{'type':'string'},'AspectRatio':{'type':'string'},'AudioGeneration':{'enum':['Enabled','Disabled']},'StorageMode':{'enum':['Temporary','Permanent']},'LogoAdd':{'type':'boolean'}}},'ExtInfo':{'type':'string','description':'Outer JSON with JSON-string WandVegaParameters; controlled allowlist only'}}}}},
}
def ref(name):return {'$ref':f'#/components/schemas/{name}'}
def obj(props,required=None):return {'type':'object','properties':props,'required':required or list(props),'additionalProperties':False}
string={'type':'string','minLength':1}
paths={}
def route(path,method,summary,body=None,response='Resource',status=200,paginated=False):
 params=[]
 if '{id}' in path:params.append({'name':'id','in':'path','required':True,'schema':string})
 if method in ('post','patch','delete'):params.append({'name':'Idempotency-Key','in':'header','required':False,'schema':{'type':'string','minLength':1,'maxLength':200}})
 if paginated:
  params += [{'name':k,'in':'query','schema':v} for k,v in {'library_key':string,'group_id':string,'limit':{'type':'integer','minimum':1,'maximum':100,'default':20},'offset':{'type':'integer','minimum':0,'default':0}}.items()]
 result=ref(response) if isinstance(response,str) else response
 op={'summary':summary,'parameters':params,'responses':{str(status):{'description':'Accepted; poll the resource' if status==202 else 'Success','content':{'application/json':{'schema':result}}},**{str(code):{'description':text,'content':{'application/json':{'schema':ref('Error')}}} for code,text in [(400,'Validation error'),(401,'Authentication required'),(403,'Ownership or scope denied'),(404,'Not found'),(409,'Idempotency or resource conflict'),(402,'Budget or available credit exceeded'),(503,'Contract gated or temporarily unavailable')]}},'security':[{'ApiToken':[]}]}
 if body is not None:op['requestBody']={'required':True,'content':{'application/json':{'schema':body}}}
 paths.setdefault(path,{})[method]=op
listing={'type':'object','properties':{'items':{'type':'array','items':ref('Resource')},'total':{'type':'integer'},'limit':{'type':'integer'},'offset':{'type':'integer'}}}
route('/v1/asset-libraries','get','List owned available asset libraries',response={'type':'object','properties':{'object':{'const':'list'},'data':{'type':'array','items':{'type':'object'}}}})
route('/v1/vod/capabilities','get','Verified model capabilities and priced tiers',response={'type':'array','items':{'type':'object'}})
route('/v1/asset-groups','post','Create non-person group',obj({'asset_library_key':string,'name':{'type':'string','minLength':1,'maxLength':256}}),status=202)
route('/v1/asset-groups','get','List owned groups',response=listing,paginated=True)
route('/v1/asset-groups/{id}','get','Group details')
route('/v1/asset-groups/{id}','patch','Rename group',obj({'name':{'type':'string','minLength':1,'maxLength':256}}),status=202)
route('/v1/asset-groups/{id}/archive','post','Archive locally; not supplier group deletion',{'type':'object'})
route('/v1/asset-groups/{id}/assets','get','List owned group assets',response=listing,paginated=True)
route('/v1/asset-groups/{id}/assets','post','Asynchronous URL import',obj({'url':{'type':'string','maxLength':8192},'asset_type':{'enum':['Image','Video','Audio']},'name':{'type':'string','maxLength':256,'default':''}},['url','asset_type']),status=202)
route('/v1/assets/{id}','get','Owned material and import status')
route('/v1/assets/{id}','patch','Rename material',obj({'name':{'type':'string','minLength':1,'maxLength':256}}))
route('/v1/assets/{id}','delete','Queue material deletion; pending references block deletion')
route('/v1/asset-operations','get','List owned operations',response=listing,paginated=True)
route('/v1/asset-operations/{id}','get','Operation status and billing')
route('/v1/visual-validation/sessions','post','Create domestic liveness H5 session',{'oneOf':[obj({'asset_library_key':string,'end_user_id':string}),obj({'project_name':string,'end_user_id':string})]})
route('/v1/visual-validation/sessions/{id}','get','H5 link and server verified status')
route('/v1/visual-validation/sessions/{id}/confirm','post','Wake authoritative server-side verification',{'type':'object'})
video={'oneOf':[ref('PlatformVideo'),ref('NativeVideo')]}
route('/v1/videos/generations','post','Queue video with independent billing reconciliation',video,response='VideoTask',status=202)
route('/v1/videos/estimates','post','No-side-effect conservative video plus material estimate',video,response={'type':'object','properties':{'estimated_credits':{'type':'number'},'video_estimated_credits':{'type':'number'},'material_estimated_credits':{'type':'number'}}})
route('/v1/tasks/{id}','get','Owned task, outputs, usage, reconciliation',response='VideoTask')
# Administrative additions reuse the existing authenticated administrator session.
for resource in ('cost-profiles','operation-prices'):
 route(f'/admin/api/vod/{resource}','get','List scoped price versions',response={'type':'array','items':{'type':'object'}})
 body = obj({'provider_id':string,'currency':{'enum':['CNY','USD']},'pricing':{'type':'object'}}) if resource=='cost-profiles' else obj({'provider_id':string,'action':{'enum':['group.create','group.rename','asset.create','asset.rename','asset.delete','liveness.verify']},'credits':{'type':'string','pattern':r'^\d+(\.\d{1,9})?$'}})
 route(f'/admin/api/vod/{resource}','post','Publish immutable price version',body,response={'type':'object'})
route('/admin/api/vod/capabilities','get','Version capability catalog',response={'type':'array','items':{'type':'object'}})
route('/admin/api/vod/providers/{id}','get','Read redacted provider contract',response={'type':'object'})
route('/admin/api/vod/providers/{id}','patch','Update verified flags and contract, immutable scope',{'type':'object'},response={'type':'object'})
route('/admin/api/vod/operations','get','Administrative operation review queue',response={'type':'array','items':ref('Resource')})
route('/admin/api/vod/operations/{id}/resolve','post','Resolve unknown submission after supplier confirmation',obj({'upstream_task_id':{'type':['string','null']},'note':{'type':'string','minLength':8,'maxLength':2000}}))
route('/admin/api/vod/tasks/{id}/usage','post','Audited settlement usage correction',obj({'usage':{'type':'object'},'note':{'type':'string','minLength':8,'maxLength':2000}}),response='VideoTask')
route('/admin/api/vod/metrics','get','Operational queue and settlement counters',response={'type':'object'})
route('/callbacks/vod/{id}','post','Durable authenticated event wakeup; authoritative query required',{'type':'object'},response={'type':'object'},status=202)
for path,item in paths.items():
 for op in item.values():
  if path.startswith('/admin/'):
   op['security']=[{'AdminSession':[]}]
   op['parameters']=[p for p in op['parameters'] if p['name']!='Idempotency-Key']
  if path.startswith('/callbacks/'):
   op['security']=[{'VodCallbackToken':[]}]
   op['parameters']=[p for p in op['parameters'] if p['name']!='Idempotency-Key']
doc={'openapi':'3.1.0','info':{'title':'VOD WAND-Vega gateway additions','version':'2026-11-05.1','description':'Incremental contract; provider features remain disabled until verified. Existing non-VOD routes retain their original behavior. API compatibility routes for liveness/material modifications currently respond HTTP 200 even when returning queued resources; poll status.'},'paths':paths,'components':{'securitySchemes':{'ApiToken':{'type':'http','scheme':'bearer'},'AdminSession':{'type':'apiKey','in':'cookie','name':'gw_session'},'VodCallbackToken':{'type':'apiKey','in':'header','name':'x-vod-callback-token'}},'schemas':schemas}}
Path('docs/vod-openapi.json').write_text(json.dumps(doc,ensure_ascii=False,indent=2)+'\n')
