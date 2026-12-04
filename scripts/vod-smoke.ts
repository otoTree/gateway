/** Disposable local browser smoke server. No real supplier calls or persistent data. */
import fastify from "fastify";
import { buildServer } from "../src/server.js";
import { loadConfig } from "../src/config/env.js";
import { encodeTencentTc3Credentials } from "../src/lib/tencent-tc3.js";
const mock = fastify(); let seq = 0;
mock.post("/", async request => {
 const action = request.headers["x-tc-action"]; const body = request.body as Record<string, unknown>;
 let result: Record<string, unknown> = {};
 if (action === "CreateAigcMaterialGroup") result = { GroupId: `mock-group-${++seq}` };
 if (action === "CreateAigcMaterial") result = { TaskId: `material-${++seq}` };
 if (action === "CreateAigcVideoTask") result = { TaskId: `video-${++seq}` };
 if (action === "DescribeTaskDetail") result = String(body.TaskId).startsWith("material-") ? { Status:"FINISH", CreateAigcMaterialTask:{ErrCode:0,Output:{AssetId:`mock-${body.TaskId}`}} } : {Status:"FINISH",AigcVideoTask:{ErrCode:0,Output:{OutputSeconds:5,FileInfos:[{FileUrl:"https://example.com/mock-video.mp4"}]}}};
 return {Response:{RequestId:"local-mock",...result}};
});
await mock.listen({host:"127.0.0.1",port:0});
const upstreamPort = (mock.server.address() as {port:number}).port;
const built = await buildServer({...loadConfig(),nodeEnv:"test",databaseUrl:"pglite://memory",redisUrl:"memory://",autoMigrate:true,billingEngine:"postgres",bootstrapAdminEmail:"vod-admin@example.test",bootstrapAdminPassword:"VodSmoke123!",tokenPepper:"local-vod-smoke",sessionPepper:"local-vod-smoke-session"});
const {store}=built;
const provider=await store.createProvider({name:"本地模拟 VOD",slug:"vod-smoke",authMode:"tencent_tc3",baseUrl:`http://127.0.0.1:${upstreamPort}/`,secretRef:`plain:${encodeTencentTc3Credentials("MOCK_ID","MOCK_KEY")}`,commonHeaders:{},commonQuery:{},status:"available",config:{subAppId:1500000001,upstreamAccountKey:"local-smoke",vod:{enabled:true,materialsVerified:true,verifiedVersions:["1.5-lite"],actionQps:100,pollIntervalMs:1000,usagePaths:{outputSeconds:"$.Response.AigcVideoTask.Output.OutputSeconds"}}}});
const library=await store.createAssetLibrary({name:"本地 VOD 素材库",projectKey:"vod-smoke",providerId:provider.id,upstreamProjectName:"",enabled:true,description:"仅本地模拟数据"});
const adapter=await store.createModelAdapter({providerId:provider.id,adapterKey:"vod-smoke",modelKey:"wand-vega-video",displayName:"Vega 本地模拟",capability:"video",enabled:true,endpoint:"/",method:"POST",assetLibraryId:library.id,parameterSchema:{},requestMapping:{strategy:"tencent-vod-vega-video",modelVersion:"1.5-lite"},responseMapping:{},poll:{},streaming:{},rateLimit:{},fallback:{}});
await store.createPricingRule({model:adapter.adapterKey,modelAdapterKey:adapter.adapterKey,capability:"video",pricingMode:"unit",billingUnit:"second",baseCredits:0,unitCredits:0,metadata:{vod:{version:1,mode:"components",rates:{"720p:without_video":{image:"0.1",outputSecond:"1"}}}},status:"active"});
const account=await store.createAccount({name:"本地测试客户",type:"customer",status:"active",billingMode:"prepaid",initialCredits:1000,metadata:{}});
await store.createUser({email:"vod-customer@example.test",password:"VodSmoke123!",name:"本地测试客户",accountId:account.id,role:"account_admin",status:"active"});
await built.app.listen({host:"127.0.0.1",port:0});
console.log(JSON.stringify({url:`http://127.0.0.1:${(built.app.server.address() as {port:number}).port}`,admin:"vod-admin@example.test",customer:"vod-customer@example.test",password:"VodSmoke123!",supplier:"local mock only"}));
for (const signal of ["SIGINT","SIGTERM"] as const) process.once(signal,async()=>{await built.app.close();await mock.close();});
