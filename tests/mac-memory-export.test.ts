import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
test('Mac return exporter scope, provenance, bounds and coherent snapshot checks pass',()=>{
  const python=process.platform==='win32'?'C:/Program Files/PyManager/python.exe':'python3';
  const result=spawnSync(python,['tests/mac-memory-export.test.py'],{cwd:process.cwd(),encoding:'utf8',timeout:30000});
  assert.equal(result.status,0,result.stderr||'Exporter test process failed.');
});
