import { parseLosslessJson, type LosslessJsonValue } from '../../src/core/json.js';

export async function recordPlaybackBinding(origin: string, inputs: ReadonlyArray<{ name: string; json: string; query?: string }>) {
  const baseHeaders = { Authorization:'MediaBrowser Client="BindingOracle", Device="Isolated", DeviceId="binding-oracle", Version="1"','Content-Type':'application/json' };
  const login=await fetch(origin+'/Users/AuthenticateByName',{method:'POST',headers:baseHeaders,body:'{"Username":"CoreFlowAdmin","Pw":"isolated-core-flow-password"}'});
  const user=await login.json();if(!user.AccessToken)throw new Error('Isolated binding login failed.');
  const headers={...baseHeaders,Authorization:baseHeaders.Authorization+`, Token="${user.AccessToken}"`};
  const records: Array<{ name: string; status: number; body: LosslessJsonValue }> = [];
  for(const input of inputs) {
    const response=await fetch(origin+'/Items/22222222222222222222222222222222/PlaybackInfo'+(input.query??''),{method:'POST',headers,body:input.json});
    const text=await response.text();let body: LosslessJsonValue = text;try{body=parseLosslessJson(text);}catch{}
    records.push({name:input.name,status:response.status,body});
  }
  return records;
}
