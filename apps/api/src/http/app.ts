import Fastify from 'fastify';

export function buildApp({logging=false,trustProxy=false}:{logging?:boolean;trustProxy?:false|string[]}={}) {
  const app=Fastify({logger:logging,trustProxy,logController:new Fastify.LogController({disableRequestLogging:true}),requestIdHeader:false,ajv:{customOptions:{coerceTypes:false,removeAdditional:false}}});
  app.addHook('onRequest',async(_request,reply)=>{
    reply.header('X-Content-Type-Options','nosniff');
    reply.header('Referrer-Policy','no-referrer');
  });
  app.get('/health',async()=>({status:'ok',service:'mailmesh-api'}));
  app.get('/ready',async(_,reply)=>{
    const ready=app.hasDecorator('managedReadiness')&&app.getDecorator<()=>boolean>('managedReadiness')();
    return reply.code(ready?200:503).send({ready});
  });
  return app;
}
