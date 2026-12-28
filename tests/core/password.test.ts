import test from 'node:test';
import assert from 'node:assert/strict';
import cases from '../fixtures/core/password-oracle.json' with { type: 'json' };
import oracle from '../fixtures/core/password-review-oracle.json' with { type: 'json' };
import { createHash, pbkdf2Sync, randomUUID } from 'node:crypto';
import { pendingPasswordUpgrade, protectImportedPassword, transferablePassword } from '../../src/core/password.js';
import { parsePasswordHash,serializePasswordHash,verifyPasswordHash,authenticatePassword,createPasswordHash,DEFAULT_ITERATIONS } from '../../src/core/password.js';

test('native C# password hashes authenticate in Node and reject a changed password',async()=>{
  for (const row of cases) {
    const hash=parsePasswordHash(row.hash);
    assert.equal(serializePasswordHash(hash),row.hash);
    assert.equal(await verifyPasswordHash(hash,row.password),true);
    assert.equal(await verifyPasswordHash(hash,row.password+'x'),false);
  }
});

test('password authentication upgrades legacy hashes and preserves modern hashes',async()=>{
  const salt=Buffer.from('1020304050607080','hex');
  const legacy=serializePasswordHash({id:'PBKDF2',parameters:new Map([['iterations','1000']]),salt,
    hash:pbkdf2Sync('password',salt,1000,32,'sha1')});
  const user={Password:legacy};
  assert.deepEqual(await authenticatePassword('tester','password',user),{Username:'tester'});
  assert.notEqual(user.Password,legacy);
  assert.equal(parsePasswordHash(user.Password).parameters.get('iterations'),String(DEFAULT_ITERATIONS));
  const current=user.Password;
  await authenticatePassword('tester','password',user);
  assert.equal(user.Password,current);
});

test('native empty-password and malformed-hash branches are retained',async()=>{
  assert.deepEqual(await authenticatePassword('tester','',{Password:null}),{Username:'tester'});
  await assert.rejects(authenticatePassword('tester','x',{Password:null}),/Invalid username/);
  await assert.rejects(authenticatePassword('tester','x',{Password:''}),/String can't be empty/);
  for (const value of ['','$','$a$$01','$a$00$','$a$00$01$02','$a$x=1,x=2$01','$a$z']) assert.throws(()=>parsePasswordHash(value));
  assert.equal(serializePasswordHash(parsePasswordHash('$a$iterations=1,')),'$a$iterations=1');
});

test('imported local logins are salted and upgraded only after a successful password check', async () => {
  const password = '读者 · ' + randomUUID();
  const legacy = createHash('sha1').update(password).digest('hex');
  const one = await protectImportedPassword(legacy);
  const two = await protectImportedPassword(legacy.toUpperCase().match(/../g)!.join('-'));
  assert.ok(one && two && one !== two && !one.toLowerCase().includes(legacy));
  assert.ok(pendingPasswordUpgrade(one));
  assert.ok(!transferablePassword(one));
  assert.equal(await protectImportedPassword(createHash('sha1').digest('hex')), undefined);
  assert.equal(await protectImportedPassword('not a verifier'), undefined);
  const account = { Password: one };
  for (const other of [legacy, password + 'x', '']) {
    await assert.rejects(authenticatePassword('Reader', other, account), /Invalid username or password/);
    assert.ok(account.Password === one);
  }
  await authenticatePassword('Reader', password, account);
  assert.ok(transferablePassword(account.Password) && !pendingPasswordUpgrade(account.Password));
  assert.ok(await verifyPasswordHash(parsePasswordHash(account.Password), password));
  assert.ok(await verifyPasswordHash(parsePasswordHash(two), password));
});

test('new CSPRNG salts retain the native PBKDF2 parameters and hex format',async()=>{
  const hash=parsePasswordHash(await createPasswordHash('password'));
  assert.equal(hash.salt.length,16);
  assert.equal(hash.hash.length,64);
  assert.equal(hash.id, 'PBKDF2-SHA512');
  assert.equal(hash.parameters.get('iterations'), '210000');
  assert.match(serializePasswordHash(hash), /^\$PBKDF2-SHA512\$iterations=210000\$[0-9A-F]{32}\$[0-9A-F]{128}$/u);
  assert.equal(await verifyPasswordHash(hash, 'password'), true);
});

test('valid salts containing zero bytes survive parsing and password verification', async () => {
  const salt = Buffer.from('000102030405060708090A0B0C0D0E00', 'hex');
  const value = { id: 'PBKDF2-SHA512', parameters: new Map([['iterations', '210000']]), salt,
    hash: pbkdf2Sync('密碼😀', salt, DEFAULT_ITERATIONS, 64, 'sha512') };
  const parsed = parsePasswordHash(serializePasswordHash(value));
  assert.deepEqual(parsed.salt, salt);
  assert.equal(await verifyPasswordHash(parsed, '密碼😀'), true);
  assert.equal(await verifyPasswordHash(parsed, '密碼😀x'), false);
});

test('native malformed Unicode and integer parser boundaries do not authenticate replaced input',async()=>{
  for (const row of oracle.results) {
    if (row.exception) assert.throws(()=>parsePasswordHash(row.input),row.input);
    else assert.equal(serializePasswordHash(parsePasswordHash(row.input)),row.canonical,row.input);
  }
  const inputs: Record<string, string | null> = {null:null,empty:'','55296':'\uD800','65533':'\uFFFD'};
  for (const row of oracle.unicode) {
    assert.ok(Object.hasOwn(inputs, row.input), row.input);
    if (row.exception) await assert.rejects(createPasswordHash(inputs[row.input]),/invalid UTF-16/);
    else {
      assert.ok(typeof row.hash === 'string', row.input);
      assert.equal(await verifyPasswordHash(parsePasswordHash(row.hash),inputs[row.input]),true,row.input);
    }
  }
  const salt=Buffer.from('1020304050607080','hex');
  for (const row of oracle.integers) {
    const hash={id:'PBKDF2',parameters:new Map([['iterations',row.input]]),salt,hash:pbkdf2Sync('p',salt,1,32,'sha1')};
    if (!row.valid || row.value<=0) await assert.rejects(verifyPasswordHash(hash,'p'));
    else assert.equal(await verifyPasswordHash(hash,'p'),true,JSON.stringify(row.input));
  }
  const replacement=parsePasswordHash(await createPasswordHash('\uFFFD'));
  await assert.rejects(verifyPasswordHash(replacement,'\uD800'),/invalid UTF-16/);
});
