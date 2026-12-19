import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { receiveApproved } from '../../src/maintenance-receive.js';

// VRC.06.01-02 前提 承認済み1件 もし 保存できない・送信元と同じ場所への指定 ならば 受領を報告せず、送信元を変えない
for (const testCase of ['memory','trailing', 'sourceTrailing']) {
  test('送信元と別のファイルにのみ受領する '+testCase, () => {
    const dir=mkdtempSync(join(tmpdir(),'inbox-file-'));
    const path=join(dir,'sender.sqlite');
    const guild='100000000000000001';
    try {
      const source=new Database(path);
      try {
        source.exec('CREATE TABLE governance_approvals (guild_id TEXT, draft_id TEXT, version INTEGER, body TEXT, approved_at_ms INTEGER)');
        source.prepare('INSERT INTO governance_approvals VALUES (?,?,?,?,?)').run(guild,'issue',1,'私的な例',100);
      } finally {source.close()}
      const destination=testCase==='memory'?':memory:':testCase==='trailing'?path+'\u3000':join(dir,'inbox.sqlite');
      const result=receiveApproved(testCase==='sourceTrailing'?path+'\u3000':path,destination,guild);
      assert.equal(result.ok,false);
      const check=new Database(path,{readonly:true,fileMustExist:true});
      try{assert.equal(check.prepare("SELECT name FROM sqlite_master WHERE name='received_requests'").get(),undefined)}
      finally{check.close()}
    }finally{rmSync(dir,{recursive:true,maxRetries:4,retryDelay:100})}
  });
}
