import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AccessRegistry } from './access-registry.mjs';
import { ReceiptStore } from './receipt-store.mjs';

test('delegated observation honors a downgrade before the response is delivered', async t => {
  const root = await mkdtemp(path.join(tmpdir(),'ob-permission-change-'));
  const registry = new AccessRegistry(path.join(root,'registry.sqlite'));
  t.after(async () => { registry.db.close(); await rm(root,{recursive:true,force:true}); });
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  const engine = {
    workspaces:new Map(),
    call(method) {
      if (method === 'observeReadOnly') return {elements:[]};
      assert.equal(method,'observe');
      started.resolve();
      return response.promise;
    },
  };
  const workspaceId = 'workspace';
  const {principalId} = await registry.admin(engine,'pair',{name:'reader'});
  registry.db.prepare('INSERT INTO tasks(id,owner) VALUES (?,?)').run(workspaceId,'owner');
  const grant = permission => registry.admin(engine,'grant',{workspaceId,principalId,permission});
  const observe = () => registry.call(engine,principalId,'observe',{workspaceId,pageId:'page'});
  await grant('control');
  const observation = observe();
  await started.promise;
  await grant('read');
  response.resolve({elements:[{ref:'control-only-handle'}]});
  await assert.rejects(observation,{code:'forbidden'});
  assert.deepEqual(await observe(),{elements:[]});
});

test('history includes older closed tasks and the latest of all retained receipts', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ob-history-'));
  const registry = new AccessRegistry(path.join(dir, 'registry.sqlite'));
  const store = new ReceiptStore();
  t.after(async () => { store.close(); registry.db.close(); await rm(dir, {recursive:true, force:true}); });
  const engine = {store, workspaces: new Map()};
  const put = registry.db.prepare('INSERT INTO tasks(id,owner,createdAt,updatedAt) VALUES(?,?,?,?)');
  put.run('closed','owner',1,1);
  put.run('other','other-owner',10,10);
  for (let i = 2; i <= 5; i++) {
    put.run('active-'+i, 'owner', i, i);
    engine.workspaces.set('active-'+i, {});
  }
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (let i = 1; i <= 10; i++) {
    store.save('owner','closed',String(i),{operationId:String(i),state:i === 10 ? 'outcome_unknown' : 'completed'});
  }
  const rows = await registry.listHistory(engine, 'owner', {limit: 1});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].workspaceId, 'closed');
  assert.equal(rows[0].operationCount, 10);
  assert.equal(rows[0].recentOperation.operationId, '10');
  assert.equal(rows[0].state, 'outcome_unknown');
  store.save('owner','closed','2',{operationId:'2',state:'cancelled'});
  const [updated] = await registry.listHistory(engine, 'owner', {limit:1});
  assert.equal(updated.recentOperation.operationId, '2');
  assert.equal(updated.state, 'cancelled');
  assert.equal(updated.operationCount, 10);
});
