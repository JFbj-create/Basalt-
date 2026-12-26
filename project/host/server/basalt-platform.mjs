import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { listModelCandidates, inspectBasaltModel, modelFileRole } from './basalt-model-files.mjs';
import { createModelMarket } from './basalt-market.mjs';
import { engineDefinition } from './basalt-engines.mjs';
import { getDownloadEngine } from './basalt-transfer.mjs';
import { discoverServiceModels } from './basalt-service-engine.mjs';
import { createComfyManager } from './basalt-comfyui.mjs';
import { createWorkflowMarket } from './basalt-workflow-market.mjs';
import { createModelConversion } from './basalt-conversion.mjs';

export function createBasaltPlatform({ native, directory, defaultModelDirectory, chooseFolder, json, error, readBody }) {
  const comfy = createComfyManager({ directory: join(directory, 'comfyui') });
  const workflowMarket = createWorkflowMarket();
  const conversions = createModelConversion({ native, directory: join(directory, 'conversions') });
  const engineState = () => { const value = native.state().engineState; return { ...value, engines: [...value.engines.filter(engine => engine.id !== 'comfyui'), comfy.engineRow()] }; };
  const market = createModelMarket({ directory: join(directory, 'market'), modelDirectory: () => native.clientSettings().modelDirectory || defaultModelDirectory(), onComplete: paths => paths.map(path => native.importModel(path)), beforeRemove: task => { if (native.modelFilesBusy?.()) throw new Error('模型文件正在转换，请等待完成。'); if (native.state().instances.some(i => task.models?.some(m => m.id === i.model))) throw new Error('请先卸载正在使用的模型，再删除下载文件。'); } });
  async function scan(input) {
    const candidates = listModelCandidates(input), main = candidates.filter(f => f.role === 'model'), auxiliary = candidates.filter(f => f.role !== 'model');
    const models = main.slice(0, 200).map(f => { try { return { ...inspectBasaltModel(f.path), status: 'valid' }; } catch (error) { return { ...f, status: 'error', error: error.message }; } });
    return { models, auxiliary, limited: main.length > 200, path: input };
  }
  return {
    close() { conversions.close(); market.close(); comfy.close(); },
    async handle(req, res, path, method, url) {
      if (!path.startsWith('/api/basalt/')) return false;
      try {
        let result, status = 200;
        if (path === '/api/basalt/conversions' && method === 'GET') result = conversions.state();
        else if (path === '/api/basalt/conversions/inspect' && method === 'POST') result = conversions.inspect(await readBody(req));
        else if (path === '/api/basalt/conversions/preview' && method === 'POST') result = conversions.preview(await readBody(req));
        else if (path === '/api/basalt/conversions' && method === 'POST') { result = conversions.start(await readBody(req)); status = 202; }
        else if (/^\/api\/basalt\/conversions\/[^/]+\/cancel$/.test(path) && method === 'POST') result = conversions.cancel(path.split('/').at(-2));
        else if (path.startsWith('/api/basalt/comfy')) {
          const parts = path.slice('/api/basalt/comfy'.length).split('/').filter(Boolean).map(decodeURIComponent);
          const input = ['POST','PUT','PATCH'].includes(method) ? await readBody(req, 26 * 1024 ** 2) : {};
          if (!parts.length && method === 'GET') result = comfy.state();
          else if (parts[0] === 'market' && parts[1] === 'search' && method === 'GET') result = await workflowMarket.search(Object.fromEntries(url.searchParams));
          else if (parts[0] === 'market' && parts[1] === 'detail' && method === 'GET') result = await workflowMarket.detail(Object.fromEntries(url.searchParams));
          else if (parts[0] === 'market' && parts[1] === 'download' && method === 'POST') {
            const item = await workflowMarket.detail(input);
            if (!item.downloadable) throw new Error(item.notice);
            result = comfy.saveWorkflow({name:item.name,document:item.document});
          }
          else if (parts[0] === 'settings' && method === 'POST') result = comfy.configure(input);
          else if (parts[0] === 'install' && method === 'POST') result = comfy.install(input);
          else if (parts[0] === 'cancel-install' && method === 'POST') result = comfy.cancelInstall();
          else if (parts[0] === 'check' && method === 'POST') result = await comfy.check();
          else if (parts[0] === 'start' && method === 'POST') result = await comfy.start(input.packId, req.headers.origin || url.origin);
          else if (parts[0] === 'stop' && method === 'POST') result = await comfy.stop();
          else if (parts[0] === 'catalog' && method === 'GET') result = comfy.catalog();
          else if (parts[0] === 'models' && parts[1] === 'detect' && method === 'POST') result = comfy.detect(input.path);
          else if (parts[0] === 'models' && method === 'POST') result = comfy.savePack(input);
          else if (parts[0] === 'models' && parts[1] && method === 'PUT') result = comfy.savePack(input, parts[1]);
          else if (parts[0] === 'models' && parts[1] && method === 'DELETE') result = comfy.removePack(parts[1]);
          else if (parts[0] === 'workflows' && !parts[1] && method === 'POST') result = comfy.saveWorkflow(input);
          else if (parts[0] === 'workflows' && parts[1] && method === 'GET') result = comfy.workflow(parts[1]);
          else if (parts[0] === 'workflows' && parts[1] && method === 'PUT') result = comfy.saveWorkflow(input,parts[1]);
          else if (parts[0] === 'workflows' && parts[1] && method === 'DELETE') result = comfy.deleteWorkflow(parts[1]);
          else if (parts[0] === 'inspect' && method === 'POST') result = await comfy.inspectWorkflow(input);
          else if (parts[0] === 'prepare' && method === 'POST') result = comfy.prepared(input.document || comfy.workflow(input.workflowId).document,input.packId,input.values);
          else if (parts[0] === 'generate' && method === 'POST') result = await comfy.generate(input);
          else if (parts[0] === 'upload' && method === 'POST') result = await comfy.upload(input);
          else if (parts[0] === 'jobs' && parts[2] === 'cancel' && method === 'POST') result = await comfy.cancel(parts[1]);
          else if (parts[0] === 'jobs' && parts[2] === 'outputs' && method === 'GET') { await comfy.serveOutput(parts[1],parts[3],res,req);return true; }
          else throw new Error('没有这个 ComfyUI 操作。');
        }
        else if (path === '/api/basalt/client' && method === 'GET') result = native.clientSettings();
        else if (path === '/api/basalt/download-engine' && method === 'GET') result = getDownloadEngine().state();
        else if (path === '/api/basalt/download-engine' && method === 'POST') result = getDownloadEngine().save(await readBody(req));
        else if (path === '/api/basalt/client' && method === 'POST') {
          const input = await readBody(req), next = {};
          if (input.modelDirectory !== undefined) {
            const value = String(input.modelDirectory).trim().replace(/^"(.*)"$/, '$1');
            if (!value || !isAbsolute(value) || /[\x00-\x1f]/.test(value)) throw new Error('请选择模型文件夹的完整路径。');
            mkdirSync(value, { recursive: true }); if (!statSync(value).isDirectory()) throw new Error('所选地址不是文件夹。'); next.modelDirectory = realpathSync(value);
          }
          if (input.defaultEngine) { engineDefinition(input.defaultEngine); native.engineManager.setDefault(input.defaultEngine); }
          if (input.setupComplete !== undefined) next.setupComplete = input.setupComplete === true;
          result = native.saveClientSettings(next);
        } else if (path === '/api/basalt/choose-model-directory' && method === 'POST') {
          const picked = await chooseFolder('选择存放模型文件的文件夹'); if (picked.unavailable) throw new Error('无法打开系统文件夹选择器，请填写完整路径。'); result = picked;
        } else if (path === '/api/basalt/models' && method === 'GET') result = { models: [...native.models(), ...comfy.models()], instances: native.state().instances, engines: engineState() };
        else if (path === '/api/basalt/scan' && method === 'POST') { const input = await readBody(req); result = await scan(String(input.path || native.clientSettings().modelDirectory || defaultModelDirectory())); }
        else if (path === '/api/basalt/import' && method === 'POST') { const input = await readBody(req); result = native.importModel(input.path, input.name); }
        else if (/^\/api\/basalt\/models\/[^/]+\/engine$/.test(path) && method === 'POST') result = native.saveModelEngine(decodeURIComponent(path.split('/')[4]), await readBody(req));
        else if (/^\/api\/basalt\/models\/[^/]+\/rescan$/.test(path) && method === 'POST') result = native.rescanModel(decodeURIComponent(path.split('/')[4]));
        else if (path === '/api/basalt/model-options' && method === 'GET') result = { fields: native.modelOptions(url.searchParams.get('engine')) };
        else if (path === '/api/basalt/engines' && method === 'GET') result = engineState();
        else if (/^\/api\/basalt\/engines\/comfyui\/(settings|check|install)$/.test(path) && method === 'POST') { const action=path.split('/').at(-1);result=action==='check'?await comfy.check():action==='install'?comfy.install():comfy.configure(await readBody(req)); }
        else if (path === '/api/basalt/engines/update-all' && method === 'POST') result = native.engineManager.installAll();
        else if (path === '/api/basalt/engines/auto-update' && method === 'POST') result = await native.engineManager.checkAndInstallAll();
        else if (/^\/api\/basalt\/engines\/[^/]+\/discover$/.test(path) && method === 'POST') {
          const id=path.split('/')[4],def=engineDefinition(id);if(!def.service)throw new Error('此引擎由客户端直接加载，无需服务模型 ID。');
          result={items:(await native.engineManager.probeService(id)).map(model=>({id:model.id})),endpoint:native.engineManager.config(id).endpoint};
        }
        else if (/^\/api\/basalt\/engines\/[^/]+\/(settings|check|install)$/.test(path) && method === 'POST') {
          const [, , , , id, action] = path.split('/');
          result = action === 'settings' ? native.engineManager.save(id, await readBody(req)) : action === 'check' ? await native.engineManager.check(id) : native.engineManager.install(id);
        } else if (path === '/api/basalt/market/categories' && method === 'GET') result = await market.categories(url.searchParams.get('provider') || 'huggingface');
        else if (path === '/api/basalt/market/search' && method === 'GET') result = await market.search(Object.fromEntries(url.searchParams));
        else if (path === '/api/basalt/market/files' && method === 'GET') result = await market.files(url.searchParams.get('provider'), url.searchParams.get('repo'));
        else if (path === '/api/basalt/market/downloads' && method === 'GET') result = { items: market.list() };
        else if (path === '/api/basalt/market/downloads' && method === 'POST') { result = await market.download(await readBody(req)); status = 202; }
        else if (/^\/api\/basalt\/market\/downloads\/[^/]+\/(pause|resume|remove)$/.test(path) && method === 'POST') { const input=await readBody(req);result=await market.action(path.split('/').at(-2),path.split('/').at(-1),input.deleteFiles===true); }
        else if (/^\/api\/basalt\/market\/downloads\/[^/]+$/.test(path) && method === 'DELETE') result = await market.cancel(path.split('/').at(-1));
        else { error(res, 404, '没有这个 Basalt 接口。'); return true; }
        json(res, status, result); return true;
      } catch (e) { error(res, 400, e.message || '操作失败，请查看引擎日志。'); return true; }
    },
  };
}
