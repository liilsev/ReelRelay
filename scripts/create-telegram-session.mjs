import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
const apiId=Number(process.env.TELEGRAM_API_ID), apiHash=process.env.TELEGRAM_API_HASH;
if(!Number.isInteger(apiId)||apiId<=0||!apiHash) throw new Error("Set TELEGRAM_API_ID and TELEGRAM_API_HASH.");
const rl=readline.createInterface({input,output}), ask=q=>rl.question(q);
const client=new TelegramClient(new StringSession(""),apiId,apiHash,{connectionRetries:5});
try {
 await client.start({
  phoneNumber:async()=>ask("Phone number (international format): "),
  phoneCode:async()=>ask("Telegram login code: "),
  password:async()=>ask("Two-step verification password (if enabled): "),
  onError:e=>console.error("Login error:",e.message)
 });
 console.log("\\nLOGIN SUCCESSFUL. Save the next line as GitHub secret TELEGRAM_SESSION_STRING:");
 console.log(client.session.save());
 console.log("\\nTreat this string like your Telegram password. Never share it or commit it.");
} finally { await client.destroy().catch(()=>{}); rl.close(); }
