const {default:makeWASocket,useMultiFileAuthState,DisconnectReason}=require('baileys');
const pino=require('pino');
(async()=>{
  const dataDir=process.env.CODEXWA_DATA_DIR||'./data';
  const auth=await useMultiFileAuthState(`${dataDir}/wa-auth`);
  const sock=makeWASocket({auth:auth.state,printQRInTerminal:true,logger:pino({level:'info'})});
  sock.ev.on('creds.update',auth.saveCreds);
  sock.ev.on('connection.update',u=>{
    const code=u?.lastDisconnect?.error?.output?.statusCode;
    const msg=u?.lastDisconnect?.error?.message||String(u?.lastDisconnect?.error||'');
    console.log('UPDATE',JSON.stringify({connection:u.connection,hasQR:!!u.qr,statusCode:code,reason:DisconnectReason[code],msg}));
  });
  setTimeout(()=>{console.log('timeout');process.exit(0)},45000);
})();
