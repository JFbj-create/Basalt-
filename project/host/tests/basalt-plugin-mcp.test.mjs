import test from 'node:test';
import assert from 'node:assert/strict';
import {manifestMcpConfig,parseMcpConfig,pluginMcpName} from '../server/basalt-plugin-mcp.mjs';
import {mcpRows} from '../server/agent/profile.mjs';
test('MCP configuration supports JSONC, optional args and remote authentication headers',()=>{
  const document='```jsonc\n{ // comment\n "servers": {"remote":{"type":"http","url":"https://example.com/mcp","headers":{"Authorization":"Bearer real-token"},}, "binary":{"command":"my-server"},},}\n```';
  const servers=parseMcpConfig(document);assert.equal(servers.remote.url,'https://example.com/mcp');assert.equal(servers.remote.headers.Authorization,'Bearer real-token');assert.deepEqual(servers.binary.args,[]);
});
test('official MCP server manifests supply package, pinned version and its actual launch subcommand',()=>{
  const servers=manifestMcpConfig({name:'io.github.morluto/rea',packages:[{registryType:'npm',identifier:'rea-agents',version:'7.1.0',transport:{type:'stdio'},packageArguments:[{type:'positional',value:'mcp'}]}]});
  assert.deepEqual(servers.rea,{command:'npx',args:['--yes','rea-agents@7.1.0','mcp']});
});
test('MCP server names fit the shared agent limit without collisions from truncation',()=>{
  const first=pluginMcpName('a'.repeat(64),'a-very-long-model-context-protocol-server-name'),second=pluginMcpName('b'.repeat(64),'a-very-long-model-context-protocol-server-name');assert.ok(first.length<=32);assert.notEqual(first,second);const skipped=[];assert.equal(mcpRows({[first]:{command:'npx',args:['--yes','sample']}},{},skipped).length,1);assert.deepEqual(skipped,[]);
});
test('required secrets and placeholder commands are reported instead of installed as runnable configurations',()=>{
  assert.equal(manifestMcpConfig({packages:[{registryType:'npm',identifier:'some-package',transport:{type:'stdio'},environmentVariables:[{name:'API_KEY',isRequired:true}]}]}),null);
  assert.equal(parseMcpConfig('{"mcpServers":{"server":{"command":"npx","args":["YOUR_PACKAGE"]}}}'),null);
});
