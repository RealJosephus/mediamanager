import { fixtureRows, fixtureString, fixtureValue } from '../helpers/required-fixture.ts';


import type { LosslessJsonValue } from '../../src/core/json.js';
import { WebSocket } from 'ws';
import { setTimeout as delay } from 'node:timers/promises';

import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';

export async function record(origin: string) {
  const records: { name: string; status?: number; body: unknown }[] = [], raw: Array<{ connection: string; message: unknown }> = [] as { connection: string; message: LosslessJsonValue; }[], sockets: WebSocket[]=[];
  const auth=(token: unknown,device: string)=>`MediaBrowser Client="SessionExpansion", Device="Isolated Device", DeviceId="${device}", Version="1.0"${token?`, Token="${token}"`:''}`;
  async function call(name: null | string,route: string,{token,device='controller',body,method=body?'POST':'GET'}: { token?: unknown; device?: string; body?: { Username: string; Pw: string; } | { SupportsMediaControl: boolean; PlayableMediaTypes: string[]; SupportedCommands: string[]; } | {}; method?: string }={}) {
    const response=await fetch(origin+route,{method,headers:{Authorization:auth(token,device),...(body?{'Content-Type':'application/json'}:{})},body:body?stringifyNativeJson(body):undefined});
    const text=await response.text();let value: LosslessJsonValue=text;try{value=parseLosslessJson(text);}catch{}
    if(name)records.push({name,status:response.status,body:value});
    return value;
  }
  async function socket(token: unknown,name: string,language='en-US') {
    const ws=new WebSocket(origin.replace('http','ws')+`/socket?ApiKey=${token}`,{headers:{'Accept-Language':language}});sockets.push(ws);
    const messages: LosslessJsonValue[]=[];
    ws.on('message',bytes=>{const message=parseLosslessJson(bytes.toString());messages.push(message);raw.push({connection:name,message});});
    await new Promise<void>((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
    async function next(type: string) {for(let n=0;n<100;n++){const index=messages.findIndex(message=>(message! as Record<string, unknown>).MessageType===type);if(index>=0)return messages.splice(index,1)[0];await delay(20);}throw new Error(`Missing ${type} on ${name}`);}
    return {ws,next,messages};
  }
  const controller=await call(null,'/Users/AuthenticateByName',{body:{Username:'CoreFlowAdmin',Pw:'isolated-core-flow-password'}});
  const player=await call(null,'/Users/AuthenticateByName',{device:'player',body:{Username:'CoreFlowAdmin',Pw:'isolated-core-flow-password'}});
  const token = fixtureString(controller, 'AccessToken'), playerToken = fixtureString(player, 'AccessToken');
  if (!token || !playerToken) throw new Error('Reference login failed.');
  const sessionId = fixtureString(player, 'SessionInfo', 'Id');
  try {
    await call('capabilities','/Sessions/Capabilities/Full',{token:playerToken,device:'player',body:{SupportsMediaControl:true,PlayableMediaTypes:['Video'],SupportedCommands:['SetVolume','DisplayMessage']}});
    const initial=await call(null,'/Sessions?deviceId=player',{token});
    records.push({name:'remote-before-socket',body:fixtureRows(initial).map((item)=>({Id:item.Id,SupportsRemoteControl:item.SupportsRemoteControl}))});
    const playerSocket=await socket(playerToken,'player','zh-CN');
    records.push({name:'force-keepalive',body:await playerSocket.next('ForceKeepAlive')});
    playerSocket.ws.send('{"MessageType":"KeepAlive"}');
    records.push({name:'keepalive',body:await playerSocket.next('KeepAlive')});
    const connected=await call(null,'/Sessions?deviceId=player',{token});
    records.push({name:'remote-with-socket',body:fixtureRows(connected).map((item)=>({Id:item.Id,SupportsRemoteControl:item.SupportsRemoteControl}))});
    const commands=[
      ['pause',`/Sessions/${sessionId}/Playing/Pause`,undefined,'Playstate'],
      ['seek',`/Sessions/${sessionId}/Playing/Seek?seekPositionTicks=9007199254740993&controllingUserId=forged`,undefined,'Playstate'],
      ['command',`/Sessions/${sessionId}/Command/VolumeUp`,undefined,'GeneralCommand'],
      ['system',`/Sessions/${sessionId}/System/ToggleFullscreen`,undefined,'GeneralCommand'],
      ['full-command',`/Sessions/${sessionId}/Command`,{Name:'SetVolume',Arguments:{Volume:'37',MixedCase:null},ControllingUserId:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'},'GeneralCommand'],
      ['message',`/Sessions/${sessionId}/Message`,{Header:' ',Text:'中文 message',TimeoutMs:9007199254740993n},'GeneralCommand'],
      ['browse',`/Sessions/${sessionId}/Viewing?itemType=Movie&itemId=22222222222222222222222222222222&itemName=Movie`,undefined,'GeneralCommand'],
      ['play',`/Sessions/${sessionId}/Playing?itemIds=22222222222222222222222222222222&playCommand=PlayNow&startPositionTicks=9007199254740993&audioStreamIndex=2&subtitleStreamIndex=3&startIndex=0&mediaSourceId=source`,undefined,'Play'],
      ['play-missing',`/Sessions/${sessionId}/Playing?itemIds=ffffffffffffffffffffffffffffffff&playCommand=PlayNext`,undefined,'Play']
    ] satisfies [unknown, unknown, unknown, unknown][];
    for(const [name,route,body,type] of commands){await call(name,route,{token,body,method:'POST'});records.push({name:`${name}-wire`,body:await playerSocket.next(type)});}
    for(const [name,route,body] of [
      ['invalid-playstate',`/Sessions/${sessionId}/Playing/999`],['invalid-ticks',`/Sessions/${sessionId}/Playing/Seek?seekPositionTicks=9223372036854775808`],
      ['missing-session','/Sessions/missing/Playing/Pause'],['missing-message',`/Sessions/${sessionId}/Message`,{}]] satisfies [unknown, unknown, unknown?][])await call(name,route,{token,body,method:'POST'});
    playerSocket.ws.send('{"MessageType":"SessionsStart","Data":"0,10000"}');
    await delay(100);
    await call('capabilities-event','/Sessions/Capabilities/Full',{token:playerToken,device:'player',body:{SupportsMediaControl:true,PlayableMediaTypes:['Video'],SupportedCommands:['SetVolume']}});
    const event=await playerSocket.next('Sessions');
    records.push({name:'sessions-event',body:{MessageType:(event! as Record<string, unknown>).MessageType,Data:(fixtureValue(event!, "Data") as Array<Record<string, unknown>>).map((item)=>({Id:item.Id,SupportsRemoteControl:item.SupportsRemoteControl,SupportedCommands:item.SupportedCommands})).sort((a,b)=>(fixtureValue(a, "Id") as string).localeCompare((b.Id as string)))}});
    playerSocket.ws.send('{"MessageType":"SessionsStop"}');
    const nextSocket=await socket(playerToken,'player-second');
    await nextSocket.next('ForceKeepAlive');
    nextSocket.ws.send('{"MessageType":"KeepAlive"}');await nextSocket.next('KeepAlive');
    await call('latest-socket',`/Sessions/${sessionId}/Playing/Unpause`,{token,method:'POST'});
    records.push({name:'latest-socket-wire',body:await nextSocket.next('Playstate')});
    nextSocket.ws.close();await new Promise<void>(resolve=>nextSocket.ws.once('close',resolve));await delay(100);
    await call('remaining-socket',`/Sessions/${sessionId}/Playing/Stop`,{token,method:'POST'});
    records.push({name:'remaining-socket-wire',body:await playerSocket.next('Playstate')});
    playerSocket.ws.close();await new Promise<void>(resolve=>playerSocket.ws.once('close',resolve));await delay(100);
    records.push({name:'ended-after-final-socket',body:fixtureRows(await call(null,'/Sessions?deviceId=player',{token})).length});
    return {records,raw,identities:{controllerId:fixtureString(controller, 'SessionInfo', 'Id'),playerId:sessionId,userId:fixtureString(controller, 'User', 'Id')}};
  } finally {for(const ws of sockets)ws.terminate();}
}
