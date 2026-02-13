const {default:makeWASocket,useMultiFileAuthState}=require('baileys');
const pino=require('pino');
(async()=>{
 const auth=await useMultiFileAuthState('/var/lib/codexwa/wa-auth');
 const sock=makeWASocket({auth:auth.state,printQRInTerminal:false,logger:pino({level:'silent'})});
 sock.ev.on('connection.update',u=>{
  if(u.connection==='open'){
   console.log('sock.user', JSON.stringify(sock.user));
   console.log('creds.me', JSON.stringify(auth.state.creds.me));
   process.exit(0);
  }
 });
 setTimeout(()=>{console.log('timeout');process.exit(1)},30000);
})();
