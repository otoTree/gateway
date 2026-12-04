/** Node.js 22 / TypeScript. Credentials stay in the server environment. */
export type Resource = { id: string; status: string; operation_id?: string; h5_link?: string; verified_group_id?: string; error?: {code:string;message:string} | null };
export type VideoTask = Resource & { stage: string; outputs: Array<{type:string;url:string;expires_at:string|null;storage_mode:string}>; billing: {status:string;reconciliation:string;estimated_credits:number;captured_credits:number} };
export type Reference = {kind:"image"|"video"|"audio";role?:"reference"|"first_frame"|"last_frame";source:{type:"asset";id:string}|{type:"url";url:string};group_id?:string};
export type VideoRequest = {model:string;input_format?:"platform";prompt?:string;asset_library_key?:string;references?:Reference[];output?:{duration?:number|"auto";resolution?:string;aspect_ratio?:"16:9"|"9:16"|"1:1"|"4:3"|"3:4"|"21:9"|"adaptive";audio?:boolean;storage_mode?:"temporary"|"permanent"};options?:{mode?:"generate"|"draft"|"finalize"|"edit"|"extend";return_last_frame?:boolean;draft_task_id?:string}};
export class VodGatewayClient {
  constructor(private readonly baseUrl:string,private readonly token:string) {}
  async request<T>(path:string,method="GET",body?:unknown,key?:string):Promise<T> {
    const response=await fetch(new URL(path,this.baseUrl),{method,headers:{authorization:`Bearer ${this.token}`,"content-type":"application/json",...(key?{"idempotency-key":key}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(30000)});
    const result:unknown=await response.json();
    if (!response.ok) throw Object.assign(new Error(`Gateway ${response.status}`),{status:response.status,result});
    return result as T;
  }
  groups(library:string,offset=0) { return this.request<{items:Resource[];total:number}>(`/v1/asset-groups?library_key=${encodeURIComponent(library)}&limit=20&offset=${offset}`); }
  createGroup(library:string,name:string,key:string) {return this.request<Resource>("/v1/asset-groups","POST",{asset_library_key:library,name},key);}
  importAsset(groupId:string,url:string,assetType:"Image"|"Video"|"Audio",name:string,key:string) {return this.request<Resource>(`/v1/asset-groups/${encodeURIComponent(groupId)}/assets`,"POST",{url,asset_type:assetType,name},key);}
  asset(assetId:string) {return this.request<Resource>(`/v1/assets/${encodeURIComponent(assetId)}`);}
  operation(operationId:string) {return this.request<Resource>(`/v1/asset-operations/${encodeURIComponent(operationId)}`);}
  validate(library:string,endUserId:string,key:string) {return this.request<Resource>("/v1/visual-validation/sessions","POST",{asset_library_key:library,end_user_id:endUserId},key);}
  validation(sessionId:string) {return this.request<Resource>(`/v1/visual-validation/sessions/${encodeURIComponent(sessionId)}`);}
  confirmValidation(sessionId:string) {return this.request<Resource>(`/v1/visual-validation/sessions/${encodeURIComponent(sessionId)}/confirm`,"POST",{});}
  estimate(input:VideoRequest) {return this.request<{estimated_credits:number;video_estimated_credits:number;material_estimated_credits:number}>("/v1/videos/estimates","POST",input);}
  generate(input:VideoRequest,key:string) {return this.request<VideoTask>("/v1/videos/generations","POST",input,key);}
  task(taskId:string) {return this.request<VideoTask>(`/v1/tasks/${encodeURIComponent(taskId)}`);}
  async wait(taskId:string,signal:AbortSignal):Promise<VideoTask> {
    for(let delay=1000;;delay=Math.min(delay*1.5,15000)) {
      signal.throwIfAborted(); const task=await this.task(taskId);
      if (["completed","failed","expired"].includes(task.status)||task.stage==="submission_unknown") return task;
      await new Promise<void>((resolve,reject)=>{const aborted=()=>{clearTimeout(timer);reject(signal.reason);};const timer=setTimeout(()=>{signal.removeEventListener("abort",aborted);resolve();},delay+Math.random()*250);signal.addEventListener("abort",aborted,{once:true});if(signal.aborted)aborted();});
    }
  }
}
