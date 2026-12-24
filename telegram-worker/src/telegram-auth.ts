export interface TelegramAuthEnv {
  BOT_TOKEN: string;
  ALLOWED_USER_ID: string;
  TELEGRAM_OIDC_CLIENT_ID: string;
  TELEGRAM_OIDC_CLIENT_SECRET: string;
  TELEGRAM_API_BASE_URL?: string;
}
const ISSUER = "https://oauth.telegram.org";
const APP_REDIRECT = "goatbrowser://telegram-auth";
const enc = new TextEncoder();
const b64u = (bytes: Uint8Array) => btoa(Array.from(bytes, b => String.fromCharCode(b)).join("")).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const unb64u = (value: string) => Uint8Array.from(atob(value.replace(/-/g,"+").replace(/_/g,"/")+"=".repeat((4-value.length%4)%4)), c=>c.charCodeAt(0));
const random = (size=32) => { const b=new Uint8Array(size); crypto.getRandomValues(b); return b64u(b); };
async function hmacKey(secret:string) {
  return crypto.subtle.importKey("raw",enc.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign","verify"]);
}
async function sign(value:string,secret:string) {
  return b64u(new Uint8Array(await crypto.subtle.sign("HMAC",await hmacKey(secret),enc.encode(value))));
}
async function verify(value:string,signature:string,secret:string) {
  try { return await crypto.subtle.verify("HMAC",await hmacKey(secret),unb64u(signature),enc.encode(value)); } catch { return false; }
}
async function stateKey(secret:string) {
  const digest=await crypto.subtle.digest("SHA-256",enc.encode(secret));
  return crypto.subtle.importKey("raw",digest,{name:"AES-GCM"},false,["encrypt","decrypt"]);
}
async function sealState(data:unknown,secret:string) {
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const encrypted=await crypto.subtle.encrypt({name:"AES-GCM",iv},await stateKey(secret),enc.encode(JSON.stringify(data)));
  const combined=new Uint8Array(iv.length+encrypted.byteLength);
  combined.set(iv,0); combined.set(new Uint8Array(encrypted),iv.length);
  return b64u(combined);
}
async function openState(value:string,secret:string) {
  const combined=unb64u(value);
  if(combined.length<29) throw new Error("invalid_state");
  const iv=combined.slice(0,12), ciphertext=combined.slice(12);
  const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv},await stateKey(secret),ciphertext);
  return JSON.parse(new TextDecoder().decode(plain));
}
function json(data:unknown,status=200) {
  return Response.json(data,{status,headers:{"cache-control":"no-store","pragma":"no-cache"}});
}
function redirectError(reason:string) {
  return Response.redirect(APP_REDIRECT+"?error="+encodeURIComponent(reason),302);
}
function parseJwt(token:string) {
  const parts=token.split(".");
  if(parts.length!==3) throw new Error("invalid_id_token");
  return {header:JSON.parse(new TextDecoder().decode(unb64u(parts[0]))),claims:JSON.parse(new TextDecoder().decode(unb64u(parts[1]))),signature:unb64u(parts[2]),signed:parts[0]+"."+parts[1]};
}
async function verifyTelegramIdToken(token:string,env:TelegramAuthEnv,nonce:string) {
  const parsed=parseJwt(token);
  if(parsed.header.alg!=="RS256"||typeof parsed.header.kid!=="string") throw new Error("unsupported_id_token_signature");
  const response=await fetch(ISSUER+"/.well-known/jwks.json",{headers:{accept:"application/json"},cf:{cacheTtl:300,cacheEverything:true} as any});
  if(!response.ok) throw new Error("telegram_signing_keys_unavailable");
  const jwks:any=await response.json();
  const jwk=(jwks.keys||[]).find((key:any)=>key.kid===parsed.header.kid&&key.kty==="RSA");
  if(!jwk) throw new Error("telegram_signing_key_not_found");
  const key=await crypto.subtle.importKey("jwk",jwk,{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["verify"]);
  const valid=await crypto.subtle.verify({name:"RSASSA-PKCS1-v1_5"},key,parsed.signature,enc.encode(parsed.signed));
  if(!valid) throw new Error("invalid_id_token_signature");
  const c=parsed.claims, now=Math.floor(Date.now()/1000);
  const aud=Array.isArray(c.aud)?c.aud:[c.aud];
  if(c.iss!==ISSUER||!aud.includes(env.TELEGRAM_OIDC_CLIENT_ID)||Number(c.exp)<=now||Number(c.iat)>now+60||c.nonce!==nonce) {
    throw new Error("invalid_id_token_claims");
  }
  const userId=String(c.id??c.sub??"");
  if(!userId||userId!==String(env.ALLOWED_USER_ID)) throw new Error("telegram_account_not_allowed");
  return {id:userId,username:String(c.preferred_username||""),name:String(c.name||[c.given_name,c.family_name].filter(Boolean).join(" ")||"Telegram user")};
}
async function issueSession(user:{id:string;username:string;name:string},secret:string) {
  const now=Math.floor(Date.now()/1000);
  const payload=b64u(enc.encode(JSON.stringify({iss:"reelrelay",sub:user.id,username:user.username,name:user.name,iat:now,exp:now+30*24*60*60})));
  return payload+"."+await sign(payload,secret);
}
async function readSession(request:Request,env:TelegramAuthEnv) {
  const header=request.headers.get("authorization")||"";
  const token=header.startsWith("Bearer ")?header.slice(7):"";
  const parts=token.split(".");
  if(parts.length!==2||!await verify(parts[0],parts[1],env.TELEGRAM_OIDC_CLIENT_SECRET)) return null;
  try {
    const p=JSON.parse(new TextDecoder().decode(unb64u(parts[0])));
    if(p.iss!=="reelrelay"||p.sub!==String(env.ALLOWED_USER_ID)||Number(p.exp)<=Math.floor(Date.now()/1000)) return null;
    return p as {sub:string;username:string;name:string;exp:number};
  } catch { return null; }
}
export async function handleTelegramAuth(request:Request,env:TelegramAuthEnv):Promise<Response|null> {
  const url=new URL(request.url);
  if(url.pathname==="/auth/telegram/callback") {
    if(request.method!=="GET") return new Response("Method not allowed",{status:405});
    const code=url.searchParams.get("code")||"", state=url.searchParams.get("state")||"";
    if(url.searchParams.has("error")) return redirectError(url.searchParams.get("error")||"telegram_login_failed");
    if(!code||!state) return redirectError("invalid_or_expired_login_state");
    let stateData:any;
    try { stateData=await openState(state,env.TELEGRAM_OIDC_CLIENT_SECRET); } catch { return redirectError("invalid_login_state"); }
    if(Number(stateData.exp)<=Math.floor(Date.now()/1000)) return redirectError("login_state_expired");
    const redirectUri=url.origin+"/auth/telegram/callback";
    const basic=btoa(env.TELEGRAM_OIDC_CLIENT_ID+":"+env.TELEGRAM_OIDC_CLIENT_SECRET);
    const body=new URLSearchParams({grant_type:"authorization_code",code,redirect_uri:redirectUri,client_id:env.TELEGRAM_OIDC_CLIENT_ID,code_verifier:String(stateData.verifier||"")});
    const tokenResponse=await fetch(ISSUER+"/token",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded",authorization:"Basic "+basic},body});
    if(!tokenResponse.ok) return redirectError("telegram_token_exchange_failed");
    const tokens:any=await tokenResponse.json();
    if(typeof tokens.id_token!=="string") return redirectError("telegram_id_token_missing");
    try {
      const user=await verifyTelegramIdToken(tokens.id_token,env,String(stateData.nonce||""));
      const session=await issueSession(user,env.TELEGRAM_OIDC_CLIENT_SECRET);
      return Response.redirect(APP_REDIRECT+"?session="+encodeURIComponent(session),302);
    } catch(error) {
      return redirectError(error instanceof Error?error.message:"telegram_verification_failed");
    }
  }
  if(url.pathname==="/auth/telegram/start") {
    if(request.method!=="GET") return new Response("Method not allowed",{status:405});
    const verifier=random(48), nonce=random(24), challenge=b64u(new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(verifier))));
    const state=await sealState({verifier,nonce,exp:Math.floor(Date.now()/1000)+600},env.TELEGRAM_OIDC_CLIENT_SECRET);
    const authUrl=new URL(ISSUER+"/auth");
    authUrl.search=new URLSearchParams({client_id:env.TELEGRAM_OIDC_CLIENT_ID,redirect_uri:url.origin+"/auth/telegram/callback",response_type:"code",scope:"openid profile telegram:bot_access",state,nonce,code_challenge:challenge,code_challenge_method:"S256"}).toString();
    return Response.redirect(authUrl.toString(),302);
  }
  if(url.pathname==="/api/auth/me") {
    const user=await readSession(request,env);
    return user?json({ok:true,id:user.sub,username:user.username,name:user.name,admin:true}):json({error:"unauthorized"},401);
  }
  if(url.pathname==="/api/telegram/send") {
    if(request.method!=="POST") return new Response("Method not allowed",{status:405});
    const user=await readSession(request,env);
    if(!user) return json({error:"unauthorized"},401);
    let input:any; try { input=await request.json(); } catch { return json({error:"bad_json"},400); }
    const message=typeof input.text==="string"?input.text.trim().slice(0,4000):"";
    if(!message) return json({error:"message_required"},400);
    const base=(env.TELEGRAM_API_BASE_URL||"https://api.telegram.org").replace(/\/+$/,"");
    const response=await fetch(base+"/bot"+env.BOT_TOKEN+"/sendMessage",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({chat_id:user.sub,text:message,disable_web_page_preview:true})});
    const result:any=await response.json().catch(()=>({}));
    if(!response.ok||result.ok===false) return json({error:"telegram_send_failed",description:String(result.description||"Telegram rejected the message").slice(0,180)},502);
    return json({ok:true,messageId:result.result?.message_id});
  }
  return null;
}
